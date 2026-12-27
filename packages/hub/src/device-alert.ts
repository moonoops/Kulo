/** Created by the Hub from the validated operation, never by a model or a client. */
export interface DeviceAlertInput {
  eventId: string;
  target: string;
  kind: "android_notify" | "ha_announce" | "ha_service";
  text: string;
  createdAt: number;
  expiresAt: number;
  /** Only present for Hub-observed Android notifications. */
  current?(): boolean;
}

/** Bound to one action and its destination. An Android smart exception still
 * requires its paired recipient to claim eventId before addressing the OS. */
export interface DeviceAlertPermit {
  isCurrent(): boolean;
  recheck(): Promise<boolean>;
  eventId?: string;
}

export type PrepareDeviceAlert = (input: DeviceAlertInput) => Promise<DeviceAlertPermit | undefined>;
