/** Settings-only projection. References are checked against their original topic and directory grant. */
export interface PreferenceSourceView {
  topicId: string;
  title: string;
  entryId: number;
  createdAt: number;
  quote: string;
}

export interface MemoryPreferenceView {
  id: string;
  version: number;
  text: string;
  updatedAt: number;
  projectName?: string;
  sources: PreferenceSourceView[];
  edited?: boolean;
  previous: Array<{ text: string; updatedAt: number }>;
}

export interface MemoryProposalView {
  id: string;
  text: string;
  current?: string;
  projectName?: string;
  source: PreferenceSourceView;
}

export interface MemoryPreferencesView {
  enabled: boolean;
  revision: string;
  entries: MemoryPreferenceView[];
  proposals: MemoryProposalView[];
  cleanupPending: boolean;
}

export type MemoryPreferenceChange = { expectedRevision: string } & (
  | { action: "edit"; id: string; text: string }
  | { action: "forget"; id: string; confirm: true }
  | { action: "accept" | "once" | "dismiss"; id: string }
  | { action: "cleanup" }
);
