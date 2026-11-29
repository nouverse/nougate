export type SelectionStrategy = 'sticky' | 'round-robin' | 'hybrid' | 'random' | 'least-used';

export interface DeviceFingerprint {
  userAgent: string;
  quotaUser: string;
  deviceId: string;
  platform: string;
  apiClient: string;
  ideType: string;
  platformName: string;
  sessionToken: string;
  cliUserAgent: string;
  cliApiClient: string;
  clientMetadata?: {
    ideType: string;
    platform: string;
    pluginType: string;
    osVersion?: string;
    arch?: string;
    sqmId?: string;
  };
  createdAt?: number;
}

export type AccountTier = 'ultra' | 'pro' | 'free';

export interface AntigravityAccount {
  email: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number; // timestamp
  projectId?: string;
  managedProjectId?: string;

  // Tier classification (affects priority sorting)
  tier?: AccountTier;

  // Rotation stats
  healthScore: number;
  modelScores?: Record<string, number>;
  lastUsed: number;
  tokenUsage: number;
  consecutiveFailures?: number;
  cooldowns?: Record<string, number>;
  history?: Array<{ timestamp: number; status: 'success' | 'error' }>;

  // Device fingerprint (persistent per account)
  fingerprint?: DeviceFingerprint;

  /**
   * Google's own words for why it closed the account, kept while the account rests for it: shown on its card, and
   * said to a client when no other account is left. Gone at its next answer, or at a reset.
   */
  closedWhy?: string;
  challenge?: {
    type: string;
    url: string;
    detectedAt: number;
    reason?: string;
    message?: string;
  };
  capabilities?: Record<string, boolean>;
  /**
   * When each capability flag was written, so a wrong one can expire.
   * See `isModelUnsupportedFor` in ./manager.ts.
   */
  capabilityFlaggedAt?: Record<string, number>;
  /**
   * Every model id Google's fetchAvailableModels listed for this account at the last fetch that
   * could be read, with quota figures or without. Absent until then. Selection reads it: see
   * `isModelUnlistedFor` in ./manager.ts.
   */
  availableModels?: string[];

  // Quota info (cached)
  quota?: Array<{
    groupName: string; // e.g., "Gemini 1.5 Pro"
    limit: string;
    usage: string;
    limitName: string;
    remainingFraction: number; // 0.0 - 1.0
    quotaLeft: string; // e.g., "80%"
    resetIn: string; // e.g., "14h 20m"
    resetTime?: string; // ISO date
    modelIds?: string[];
  }>;
}

export interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
  refresh_token?: string;
}
