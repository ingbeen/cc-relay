export interface Waiting {
  readonly stepStartedAt: number;
  readonly rateLimits: readonly { readonly kind: string; readonly percentUsed: number; readonly resetsAt?: string }[];
}

export interface Kept {
  readonly waiting?: Waiting;
  readonly isRelayed: boolean;
  readonly hasLeftRequest?: boolean;
}

declare module 'claude-code' {
  interface PluginState {
    'cc-relay': { kept: Kept; isHandoffAsked: boolean };
  }
}
