import { createDatabaseClient, createSiteContext, errorResponse } from './_qoder/backend.mjs';
import { createApplication } from './app.mjs';
import { SupabaseStore } from './store.mjs';

// Worker injects ./_qoder/backend.mjs at deployment. Do not package that path.
// All application modules below are relative, self-contained Function sources.
const env = Object.fromEntries([
  'APP_ENCRYPTION_KEY', 'QWEN_API_KEY', 'QWEN_BASE_URL', 'QWEN_MODEL',
  'QWEN_ALLOW_CUSTOM_ENDPOINT', 'MODEL_TIMEOUT_MS', 'MODEL_ROOM_DAILY_LIMIT',
  'MODEL_SITE_DAILY_BUDGET', 'MODEL_MAX_CONCURRENCY', 'REAL_PUBLICATIONS_ENABLED',
  'REAL_COMMENTS_ENABLED', 'MODERATOR_USER_IDS',
].map(name => [name, Deno.env.get(name)]).filter(([, value]) => value !== undefined));

const application = createApplication({
  store: new SupabaseStore(createDatabaseClient()),
  env,
  production: true,
});

Deno.serve(async request => {
  let context;
  try {
    const cookieHeader = request.headers.get('cookie');
    context = createSiteContext(request);
    const cleanedRequest = context.request;
    const applicationRequest = cookieHeader && !cleanedRequest.headers.get('cookie')
      ? new Request(cleanedRequest, { headers: { ...Object.fromEntries(cleanedRequest.headers), cookie: cookieHeader } })
      : cleanedRequest;
    return await application({ ...context, request: applicationRequest });
  } catch (error) {
    return errorResponse(error, context?.requestId);
  }
});
