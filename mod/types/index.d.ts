export interface Waiting {
  readonly stepStartedAt: number;
  readonly rateLimits: readonly { readonly kind: string; readonly percentUsed: number; readonly resetsAt?: string }[];
}

export interface Kept {
  readonly waiting?: Waiting;
  readonly isHandoffAsked: boolean;
  readonly isRelayed: boolean;
}

declare module 'claude-code' {
  interface PluginState {
    'cc-relay': { kept: Kept };
  }
}
