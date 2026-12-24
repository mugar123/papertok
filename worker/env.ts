import type { TextExtractionEnv } from './paper-text.ts';
import type { EmbeddingEnv } from './paper-store.ts';
// Bindings come from Wrangler. Configuration may be absent in local requests;
// optional secrets are provisioned separately from wrangler.toml.
export type WorkerEnv = {
  [Key in keyof Env]?: Key extends 'AI' ? TextExtractionEnv['AI'] & EmbeddingEnv['AI'] : Env[Key] extends string ? string : Env[Key];
} & Partial<Record<
  | 'AI_ANNOTATION_MODEL'
  | 'AI_UNLIMITED_EMAILS'
  | 'ANTHROPIC_API_KEY'
  | 'AUTHOR_PORTRAIT_ORCID_MODE'
  | 'AUTHOR_PORTRAIT_ORCID_TOKEN'
  | 'AUTHOR_PORTRAIT_ALLOWED_HOSTS'
  | 'CARTESIA_API_KEY'
  | 'CORE_API_KEY'
  | 'DESKTOP_DEVELOPER_UIDS'
  | 'DESKTOP_PREVIEW_TESTER_UIDS'
  | 'ELEVENLABS_API_KEY'
  | 'EMAIL_DELIVERY_LEDGER_FALLBACK'
  | 'FIREBASE_SERVICE_ACCOUNT_EMAIL'
  | 'FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY'
  | 'FULL_PAPER_TRANSLATION_ENABLED'
  | 'GEMINI_API_KEY'
  | 'GETFTR_API_KEY'
  | 'GETFTR_API_URL'
  | 'GITHUB_DESKTOP_REPO'
  | 'GITHUB_DESKTOP_TOKEN'
  | 'GITHUB_PREVIEW_REPO'
  | 'MCP_AGENT_TOKEN_SECRET'
  | 'NAN_API_KEY'
  | 'NASA_ADS_API_TOKEN'
  | 'NCBI_API_KEY'
  | 'OPENCITATIONS_ACCESS_TOKEN'
  | 'OPENALEX_API_KEY'
  | 'OPENREVIEW_PASSWORD'
  | 'OPENREVIEW_USERNAME'
  | 'ORCID_CLIENT_ID'
  | 'ORCID_CLIENT_SECRET'
  | 'PDF_GLOBAL_MINUTE_LIMIT'
  | 'PDF_RATE_LIMIT_SECRET'
  | 'POSTHOG_PROJECT_TOKEN'
  | 'RESEND_API_KEY'
  | 'SCOPUS_PROXY_URL'
  | 'SCOPUS_PROXY_SECRET'
  | 'SCOPUS_VIEW'
  | 'SEMANTIC_SCHOLAR_API_KEY'
  | 'UNPAYWALL_EMAIL'
  | 'ZOTERO_CLIENT_KEY'
  | 'ZOTERO_CLIENT_SECRET'
  | 'ZOTERO_TOKEN_KEY',
  string
>> & {
  AI_REWRITE_STORE?: Env['NOTIFICATION_STORE'];
  // Optional: without it, Preview builds come from the private GitHub repository (desktop-releases.ts).
  DESKTOP_PREVIEW_BUCKET?: Pick<R2Bucket, 'get' | 'list'>;
};

export type WorkerGlobals = typeof globalThis & { caches?: CacheStorage };
