import type { ModelConfigurationApi } from "@kulo/protocol";
import { rest } from "../../kulo-api";

const P = "/api/settings/model-configuration";
export const modelConfigurationApi: ModelConfigurationApi = {
  workspace: (clientId, signal) => rest.get(`${P}?clientId=${encodeURIComponent(clientId)}`, { signal }),
  prepare: (body) => rest.post(`${P}/prepare`, body),
  update: (body) => rest.put(`${P}/draft`, body),
  credential: (body) => rest.post(`${P}/credential`, body),
  discover: (body) => rest.post(`${P}/discover`, body),
  test: (body, signal) => rest.post(`${P}/test`, body, { signal }),
  save: (body) => rest.post(`${P}/save`, body),
  discard: async (body) => { await rest.del(`${P}/draft`, body); },
};
