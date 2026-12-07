"""Official Hindsight extension slots; authorization also runs after alias resolution."""
from hindsight_api.extensions import BankListResult, BankListScope, OperationValidatorExtension, ValidationResult
from hindsight_api.extensions.tenant import AuthenticationError, Tenant, TenantContext, TenantExtension

from .policy import AccessPolicy

_ALLOWED_CONFIG_FIELDS = frozenset({
    "retain_extraction_mode", "store_document_text", "enable_observations",
    "enable_auto_consolidation", "retain_strategies", "retain_mission", "observations_mission",
})
_SHARED_PAGE_WRITE_OPS = frozenset({
    "create_knowledge_folder", "create_knowledge_page", "create_page_folder", "create_page",
    "update_knowledge_page", "rename_knowledge_node", "move_knowledge_node",
})
_PRIVATE_CURATION_WRITE_OPS = frozenset({"create_mental_model", "update_mental_model", "update_memory_unit"})
_PRECHECK_OPS = frozenset({"recall", "reflect", "retain", "mental_model_create", "mental_model_refresh"})
_CURATION_ROLES = frozenset({"router", "manager"})


class KuloTenantExtension(TenantExtension):
    def __init__(self, config: dict[str, str], *, policy: AccessPolicy | None = None):
        super().__init__(config)
        self.policy = policy or AccessPolicy.from_env()

    async def authenticate(self, context) -> TenantContext:
        if self.policy.role_for_key(context.api_key) is None:
            raise AuthenticationError("Invalid memory credential")
        return TenantContext(schema_name=self.policy.schema)

    async def list_tenants(self) -> list[Tenant]: return [Tenant(schema=self.policy.schema)]

    async def get_allowed_config_fields(self, context, bank_id: str) -> set[str]:
        if self.policy.role_for_key(getattr(context, "api_key", None)) == "manager" and bank_id in (self.policy.private_bank, self.policy.shared_bank):
            return set(_ALLOWED_CONFIG_FIELDS)
        return set()


def _op_validator(*, write: bool, curation_error: str | None = None):
    async def _validate(self: "KuloOperationValidator", ctx) -> ValidationResult:
        if curation_error and not self._is_internal(ctx) and self._role(ctx) not in _CURATION_ROLES:
            return ValidationResult.reject(curation_error, status_code=403)
        return self._authorize(ctx, write=write)
    return _validate


class KuloOperationValidator(OperationValidatorExtension):
    def __init__(self, config: dict[str, str], *, policy: AccessPolicy | None = None):
        super().__init__(config)
        self.policy = policy or AccessPolicy.from_env()

    def _role(self, ctx) -> str | None:
        return self.policy.role_for_key(ctx.request_context.api_key if ctx.request_context is not None else None)

    def _is_internal(self, ctx) -> bool:
        return bool(ctx.request_context is not None and ctx.request_context.internal)

    def _authorize(self, ctx, *, write: bool) -> ValidationResult:
        if ctx.bank_id not in (self.policy.private_bank, self.policy.shared_bank):
            return ValidationResult.reject("Memory access denied", status_code=403)
        if self._is_internal(ctx):
            return ValidationResult.accept()
        role = self._role(ctx)
        if role is None:
            return ValidationResult.reject("Invalid memory credential", status_code=401)
        return ValidationResult.accept() if self.policy.allows(role, ctx.bank_id, write=write) else ValidationResult.reject("Memory access denied", status_code=403)

    async def precheck(self, ctx) -> ValidationResult:
        op = str(ctx.operation)
        if op not in _PRECHECK_OPS:
            return ValidationResult.reject("Memory operation is not available", status_code=403)
        if op in {"mental_model_create", "mental_model_refresh"} and not self._is_internal(ctx) and self._role(ctx) not in _CURATION_ROLES:
            return ValidationResult.reject("Mental model writes require private bank curation privilege", status_code=403)
        return self._authorize(ctx, write=op not in {"recall", "reflect"})

    async def validate_bank_read(self, ctx) -> ValidationResult:
        if str(ctx.operation) == "export_knowledge_base" and not self._is_internal(ctx) and self._role(ctx) != "manager":
            return ValidationResult.reject("Knowledge base export is disabled for runtime credentials", status_code=403)
        return self._authorize(ctx, write=False)

    async def validate_bank_write(self, ctx) -> ValidationResult:
        res = self._authorize(ctx, write=True)
        if not res.allowed or self._is_internal(ctx):
            return res
        role, op = self._role(ctx), str(ctx.operation)
        if role == "manager" or op in _SHARED_PAGE_WRITE_OPS or (op in _PRIVATE_CURATION_WRITE_OPS and role == "router"):
            return res
        return ValidationResult.reject("Bank management is not available to memory runtime credentials", status_code=403)

    async def validate_import(self, ctx) -> ValidationResult:
        return ValidationResult.reject("Bank import is not available to memory runtime credentials", status_code=403)

    def _readable_banks(self, request_context) -> list[str]:
        if request_context is not None and request_context.internal:
            return [self.policy.private_bank, self.policy.shared_bank]
        role = self.policy.role_for_key(request_context.api_key if request_context is not None else None)
        if role in _CURATION_ROLES:
            return [self.policy.private_bank, self.policy.shared_bank]
        if role == "worker":
            return [self.policy.shared_bank]
        return []

    async def bank_list_scope(self, request_context) -> BankListScope:
        return BankListScope(bank_ids=self._readable_banks(request_context))

    async def filter_bank_list(self, ctx) -> BankListResult:
        allowed = set(self._readable_banks(ctx.request_context))
        return BankListResult(banks=[b for b in ctx.banks if b.get("bank_id") in allowed])

    async def validate_knowledge_bank_read(self, ctx) -> ValidationResult:
        return ValidationResult.reject("Knowledge banks are not available", status_code=403)

    async def validate_knowledge_bank_write(self, ctx) -> ValidationResult:
        return ValidationResult.reject("Knowledge banks are not available", status_code=403)

    async def validate_create_knowledge_bank(self, ctx) -> ValidationResult:
        return ValidationResult.reject("Knowledge banks are not available", status_code=403)

    async def knowledge_bank_list_scope(self, request_context) -> BankListScope:
        return BankListScope(bank_ids=[])

    async def filter_knowledge_bank_list(self, ctx) -> BankListResult:
        return BankListResult(banks=[])

    validate_recall = validate_reflect = validate_mental_model_get = _op_validator(write=False)
    validate_retain = validate_create_bank = validate_consolidate = validate_mental_model_candidate = _op_validator(write=True)
    validate_mental_model_refresh = _op_validator(write=True, curation_error="Mental model refresh requires private bank curation privilege")
    validate_memory_update = _op_validator(write=True, curation_error="Memory invalidation requires private bank curation privilege")
