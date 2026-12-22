/**
 * CoilCoil's side of an MCP server's OAuth flow.
 *
 * The MCP SDK does the protocol — metadata discovery, dynamic client
 * registration, PKCE, the token exchange and refresh — and asks an
 * `OAuthClientProvider` for exactly two things: where to keep the credentials,
 * and how to put a browser in front of the user. This is that seam, and it is
 * the whole reason replacing pi-mcp-adapter gets rid of the keychain dialog:
 * storage is ours to choose, so it goes in CoilCoil's own file (see
 * `credential-store.ts`) rather than the login keychain.
 *
 * One instance serves one server. Tokens, client registrations and PKCE
 * verifiers must not cross between servers, and keying the store by the
 * server's address rather than by this object is what keeps that true across
 * restarts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { parseErrorResponse, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { ServerError, TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  OAuthTokensSchema,
  type OAuthClientInformationFull,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { credentialKey, McpRefreshLockBusyError, type McpCredentialRecord, type McpCredentialStore } from "./credential-store.js";
import type { McpDiagnosticLogger } from "./diagnostic.js";

export interface McpOAuthOptions {
  /** The MCP server this authorization belongs to. */
  serverUrl: string;
  store: McpCredentialStore;
  /** Where the authorization server sends the browser back to. */
  redirectUrl: string;
  /**
   * Hand the authorization page to the user.
   *
   * Kept as a callback because who opens it differs by caller: the desktop app
   * sends it to the system browser, and a test just records it.
   */
  openAuthorization: (url: URL) => void | Promise<void>;
  /** Shown on the authorization server's consent screen. */
  clientName?: string;
  clientUri?: string;
  /** Optional sink for redacted authentication lifecycle diagnostics. */
  diagnostic?: McpDiagnosticLogger;
}

const DEFAULT_CLIENT_NAME = "CoilCoil";
const DEFAULT_CLIENT_URI = "https://github.com/Harukaon/CoilCoil";

interface RefreshContext {
  /** The token this SDK auth attempt read, not whatever is currently on disk. */
  attemptedRefreshToken?: string;
  /** The access token the server turned down, which is what started the attempt. */
  rejectedAccessToken?: string;
}

const refreshContexts = new AsyncLocalStorage<RefreshContext>();

/**
 * Refreshes in flight in this process, by credential file, server and token.
 *
 * Keyed by the file rather than by the store object: every session builds its
 * own store over the same file, so an object key joined nothing in the real app
 * and several sessions each spent the same one-use token.
 */
const refreshRequests = new Map<string, Promise<Response>>();

function cachedTokenResponse(tokens: OAuthTokens): Response {
  return new Response(JSON.stringify(tokens), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export class McpOAuthProvider implements OAuthClientProvider {
  private readonly key: string;
  /** The authorization page for the attempt in flight, for a retry to reopen. */
  private lastAuthorizationUrl?: URL;

  constructor(private readonly options: McpOAuthOptions) {
    this.key = credentialKey(options.serverUrl);
  }

  get redirectUrl(): string {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.options.clientName ?? DEFAULT_CLIENT_NAME,
      client_uri: this.options.clientUri ?? DEFAULT_CLIENT_URI,
      redirect_uris: [this.options.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /**
   * The `state` this attempt runs under.
   *
   * It is also the key the loopback listener files the redirect under, so it is
   * persisted rather than generated per call: the browser comes back in a
   * different turn, and a `state` that had only ever existed in memory would no
   * longer match if the flow were resumed.
   */
  state(): string {
    const existing = this.options.store.get(this.key)?.state;
    if (existing) return existing;
    const next = randomUUID();
    this.options.store.update(this.key, { url: this.options.serverUrl, state: next });
    return next;
  }

  /**
   * 之前动态注册下来的 client，前提是它注册的回调地址还是我们现在这一个。
   *
   * 回调监听器按 7842、7843、7844… 依次找空位，所以某次授权可能是在 7843 上注册
   * 的；等端口腾出来、这次回到 7842，再拿那个旧 client_id 去发起授权，授权服务器
   * 只会回一句「redirect_uri 与注册时不一致」——而且会一直这样，因为我们每次都把
   * 那份过期的注册信息原样拿出来用。
   *
   * 对不上就当作没注册过，让 SDK 重新做一次动态注册，把当前地址注册进去。服务器
   * 没回 redirect_uris 的情况不判断：那是它没告诉我们，不是对不上。
   *
   * 手里还有续期凭证时例外：续期用不到回调地址，而凭证只认当初领它的那个 client。
   * 正式版占着 7842、开发版退到 7843 时，换个新 client 去续期会被判凭证无效，好好的
   * 登录就没了。凭证真失效会先被清掉，SDK 再问一次时自然走到重新注册。
   */
  clientInformation(): OAuthClientInformationMixed | undefined {
    const stored = this.options.store.get(this.key)?.clientInformation as OAuthClientInformationMixed | undefined;
    if (!stored) return undefined;
    return this.registeredHere() || this.storedTokens()?.refresh_token ? stored : undefined;
  }

  /** Whether the stored registration covers the callback address in use now. */
  private registeredHere(): boolean {
    const stored = this.options.store.get(this.key)?.clientInformation;
    const registered = (stored as { redirect_uris?: unknown } | undefined)?.redirect_uris;
    if (!Array.isArray(registered) || registered.length === 0) return true;
    return registered.includes(this.options.redirectUrl);
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    this.options.store.update(this.key, {
      url: this.options.serverUrl,
      clientInformation: clientInformation as unknown as OAuthClientInformationFull,
    });
  }

  tokens(): OAuthTokens | undefined {
    const tokens = this.storedTokens();
    const context = refreshContexts.getStore();
    if (context && tokens?.refresh_token) context.attemptedRefreshToken = tokens.refresh_token;
    return tokens;
  }

  /** Keep the SDK's token read and its eventual save/invalidation in one request context. */
  withAuthContext<T>(work: () => Promise<T>, rejectedAccessToken?: string): Promise<T> {
    return refreshContexts.run({ rejectedAccessToken }, work);
  }

  /** Remember which access token a request was refused with; see `refresh`. */
  noteRejectedAccessToken(token: string | undefined): void {
    const context = refreshContexts.getStore();
    if (context && token) context.rejectedAccessToken = token;
  }

  private storedTokens(): OAuthTokens | undefined {
    return this.options.store.get(this.key)?.tokens as OAuthTokens | undefined;
  }

  /**
   * A rotating refresh token may only be presented to the server once. The SDK
   * invokes auth() independently for each 401, so its transport has no lock.
   *
   * One refresh runs at a time per login, across sessions and processes, and its
   * result is on disk before the next one looks. The next one then compares what
   * it finds with the access token it was refused with: if that has already been
   * replaced there is nothing to refresh, even when the SDK read the new refresh
   * token in the meantime and is asking to spend that one.
   */
  async refresh(body: URLSearchParams, fetchRefresh: () => Promise<Response>): Promise<Response> {
    const attempted = body.get("refresh_token");
    if (!attempted) return fetchRefresh();
    const rejected = refreshContexts.getStore()?.rejectedAccessToken;
    const id = JSON.stringify([this.options.store.file, this.key, attempted, rejected]);
    let request = refreshRequests.get(id);
    if (request) {
      this.options.diagnostic?.("info", "oauth_refresh_reused");
    } else {
      request = this.refreshOnce(attempted, rejected, fetchRefresh);
      refreshRequests.set(id, request);
      const settled = (): void => { refreshRequests.delete(id); };
      request.then(settled, settled);
    }
    return (await request).clone();
  }

  private async refreshOnce(
    attempted: string,
    rejected: string | undefined,
    fetchRefresh: () => Promise<Response>,
  ): Promise<Response> {
    const replacement = (): OAuthTokens | undefined => {
      const current = this.storedTokens();
      if (!current?.access_token) return undefined;
      const replaced = (current.refresh_token && current.refresh_token !== attempted)
        || (rejected && current.access_token !== rejected);
      // Without a rejected token to compare, a different refresh token is the only
      // sign; with one, still holding it means the login on disk is just as dead.
      return replaced && current.access_token !== rejected ? current : undefined;
    };
    try {
      return await this.options.store.withRefreshLock(this.key, async () => {
        const already = replacement();
        if (already) {
          this.options.diagnostic?.("info", "oauth_refresh_reused");
          return cachedTokenResponse(already);
        }
        if (!this.storedTokens()) {
          // Signed out, or found dead by whoever held the lock before.
          return new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        const response = await fetchRefresh();
        if (response.ok) {
          await this.persistRefreshed(attempted, response.clone());
          return response;
        }
        // A login finished in the browser meanwhile, or an older version that
        // does not take the lock refreshed: this failure is about a spent token.
        const latest = replacement();
        if (latest) return cachedTokenResponse(latest);
        if (!this.registeredHere() && await parseErrorResponse(response.clone()) instanceof ServerError) {
          throw this.refreshUnavailable(`HTTP ${response.status}`, response.status);
        }
        return response;
      });
    } catch (error) {
      if (error instanceof McpRefreshLockBusyError) throw new TemporarilyUnavailableError(error.message);
      if (error instanceof TemporarilyUnavailableError || this.registeredHere()) throw error;
      throw this.refreshUnavailable(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The SDK answers an outage of the token endpoint by opening a login page. With
   * a registration made for another callback port that page cannot work, so stop
   * there and keep the login. The status lets 认证 replace it, as for any server
   * that answered with an error.
   */
  private refreshUnavailable(reason: string, status?: number): Error {
    return Object.assign(new TemporarilyUnavailableError(`登录续期暂时没有成功，登录信息仍然保留：${reason}`), { code: status });
  }

  /**
   * Save before the lock is released; the SDK's own save comes too late for the
   * next process in line. Skipped if the user signed out or in again meanwhile.
   */
  private async persistRefreshed(attempted: string, response: Response): Promise<void> {
    const parsed = OAuthTokensSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) return;
    const tokens: OAuthTokens = { refresh_token: attempted, ...parsed.data };
    const saved = this.options.store.updateIf(
      this.key,
      (current) => (current?.tokens as OAuthTokens | undefined)?.refresh_token === attempted,
      { url: this.options.serverUrl, tokens: tokens as unknown as Record<string, unknown>, codeVerifier: undefined, state: undefined },
    );
    if (saved) this.options.diagnostic?.("info", "oauth_tokens_saved", this.tokenSummary(tokens));
  }

  private tokenSummary(tokens: OAuthTokens): Record<string, unknown> {
    const value = tokens as OAuthTokens & { expires_in?: unknown; scope?: unknown; token_type?: unknown };
    return {
      hasAccessToken: typeof value.access_token === "string" && value.access_token.length > 0,
      hasRefreshToken: typeof value.refresh_token === "string" && value.refresh_token.length > 0,
      expiresIn: typeof value.expires_in === "number" ? value.expires_in : undefined,
      hasScope: typeof value.scope === "string" && value.scope.length > 0,
      tokenType: typeof value.token_type === "string" ? value.token_type : undefined,
    };
  }

  /**
   * Keep what came back from the token endpoint.
   *
   * The PKCE verifier and the `state` are spent at this point and are dropped
   * in the same write: leaving them behind would let a replayed redirect be
   * accepted against a flow that has already finished.
   */
  saveTokens(tokens: OAuthTokens): void {
    const attempted = refreshContexts.getStore()?.attemptedRefreshToken;
    // Already written by the refresh that fetched it.
    if (attempted && this.storedTokens()?.access_token === tokens.access_token) return;
    const saved = this.options.store.updateIf(
      this.key,
      (current) => !attempted || (current?.tokens as OAuthTokens | undefined)?.refresh_token === attempted,
      {
        url: this.options.serverUrl,
        tokens: tokens as unknown as Record<string, unknown>,
        codeVerifier: undefined,
        state: undefined,
      },
    );
    if (!saved) {
      this.options.diagnostic?.("info", "oauth_stale_token_result_ignored");
      return;
    }
    this.options.diagnostic?.("info", "oauth_tokens_saved", this.tokenSummary(tokens));
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.lastAuthorizationUrl = authorizationUrl;
    this.options.diagnostic?.("info", "oauth_authorization_started", {
      hasState: Boolean(authorizationUrl.searchParams.get("state")),
    });
    await this.options.openAuthorization(authorizationUrl);
  }

  /** The page the browser was sent to, so the panel can offer to reopen it. */
  get authorizationUrl(): URL | undefined {
    return this.lastAuthorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.options.store.update(this.key, { url: this.options.serverUrl, codeVerifier });
    this.options.diagnostic?.("info", "oauth_authorization_prepared");
  }

  codeVerifier(): string {
    const stored = this.options.store.get(this.key)?.codeVerifier;
    if (!stored) throw new Error("这次授权的校验码已经不在了，请重新发起认证。");
    return stored;
  }

  /**
   * Throw away what the server says is no longer good.
   *
   * The SDK calls this when it is told a credential is stale, and honouring it
   * is what keeps an expired registration from being retried forever. `all` is
   * also what 登出 goes through, so it clears the record outright rather than
   * leaving a registration the user believes they discarded.
   */
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    const attempted = refreshContexts.getStore()?.attemptedRefreshToken;
    if (scope === "discovery") return;
    // Decided against the file under its lock: another process may have just
    // replaced the login this verdict was about.
    const applies = (current: McpCredentialRecord | undefined): boolean =>
      (scope !== "tokens" && scope !== "all") || !attempted
      || (current?.tokens as OAuthTokens | undefined)?.refresh_token === attempted;
    const applied = scope === "all"
      ? this.options.store.clearIf(this.key, applies)
      : this.options.store.updateIf(this.key, applies, {
        client: { clientInformation: undefined },
        tokens: { tokens: undefined },
        verifier: { codeVerifier: undefined, state: undefined },
      }[scope]) !== undefined;
    if (applied) this.options.diagnostic?.("warn", "oauth_credentials_invalidated", { scope });
    else this.options.diagnostic?.("info", "oauth_stale_invalidation_ignored", { scope });
  }
}
