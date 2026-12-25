export interface ContactAlias {
  shorthand: string;
  email: string;
  label?: string;
  color?: string;
}

export interface ClientConfig {
  accountEmail: string;
  defaultDomain: string;
  basePath: string;
  aliases: ContactAlias[];
}

export interface BootstrapResponse {
  config: ClientConfig;
  session: JmapSession;
}

export interface JmapSession {
  capabilities: Record<string, Record<string, unknown>>;
  accounts: Record<string, JmapAccount>;
  primaryAccounts: Record<string, string>;
  username: string;
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  eventSourceUrl: string;
  state: string;
}

export interface JmapAccount {
  name: string;
  isPersonal: boolean;
  isReadOnly: boolean;
  accountCapabilities: Record<string, Record<string, unknown>>;
}
