// Apps that connect in one step. To add one, add an entry here; nothing else needs to change.
//
//   fields   what the person enters. `secret: true` fields are encrypted, the rest are stored as plain settings
//   host     where requests go; `resolve` overrides it when the host depends on the path
//   sign     adds credentials to a request as it leaves; the default is "Authorization: Bearer <token>"
//   reads    which calls only read and so run without approval; the default is GET
//   allowed  calls outside this are refused outright, even with approval
//   test     a harmless read that proves the connection works; `account` turns its reply into a label
//   guide    what an agent is told about the app
import { signAws } from './sigv4.js';

const token = (label = 'Token', placeholder = '') => ({ id: 'token', label, placeholder, secret: true });
const oauthFields = idLabel => [{ id: 'clientId', label: idLabel }, { id: 'clientSecret', label: 'Client secret', secret: true }];
const isGet = m => m === 'GET';
// Meta lets a GET act as another method through ?method=, so that never counts as reading.
const metaRead = (m, u) => isGet(m) && ![...u.searchParams.keys()].some(k => k.toLowerCase() === 'method');

export const CATALOG = {
  outlook: {
    name: 'Outlook', mark: 'Ou', about: 'Read and send email, and manage your calendar.', host: 'graph.microsoft.com',
    link: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    steps: ['Register an app and choose “any organizational directory and personal Microsoft accounts”.', 'Add the return address below as a Web redirect.', 'Create a client secret and copy its Value.'],
    fields: oauthFields('Application (client) ID'),
    oauth: { authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scope: 'offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite Contacts.Read' },
    test: '/v1.0/me', account: r => r.mail ?? r.userPrincipalName,
    guide: 'Microsoft Graph. GET /v1.0/me/messages?$top=10&$select=subject,from,receivedDateTime,bodyPreview ; GET /v1.0/me/calendarView?startDateTime=&endDateTime= ; POST /v1.0/me/sendMail ; POST /v1.0/me/events',
  },
  google: {
    name: 'Gmail and Google Calendar', mark: 'Go', about: 'Read and send email, and manage your calendar.', host: 'www.googleapis.com',
    link: 'https://console.cloud.google.com/apis/credentials',
    steps: ['Turn on the Gmail and Google Calendar APIs.', 'Create an OAuth client of type Web application.', 'Add the return address below as an authorized redirect.'],
    fields: oauthFields('Client ID'),
    oauth: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events', extra: { access_type: 'offline', prompt: 'consent' } },
    resolve: path => (path.startsWith('/gmail/') ? 'gmail.googleapis.com' : 'www.googleapis.com'),
    test: '/oauth2/v3/userinfo', account: r => r.email,
    guide: 'GET /gmail/v1/users/me/messages?q=&maxResults=10 ; GET /gmail/v1/users/me/messages/ID?format=metadata ; POST /gmail/v1/users/me/messages/send with {"raw": base64url MIME} ; GET or POST /calendar/v3/calendars/primary/events',
  },
  bank: {
    name: 'Bank and credit cards', mark: 'Ba', about: 'See balances, transactions and card payments due. Read-only: agents cannot move money or pay, and Dispatch never asks for a card number.',
    link: 'https://dashboard.plaid.com/developers/keys',
    steps: ['Create a Plaid account and copy your client ID and secret.', 'Continue, then sign in to your bank on Plaid’s page. Your bank password never reaches Dispatch.'],
    fields: [{ id: 'clientId', label: 'Plaid client ID' }, { id: 'clientSecret', label: 'Plaid secret', secret: true }, { id: 'env', label: 'Use', options: { production: 'My real accounts', sandbox: 'Plaid test accounts' } }, { id: 'country', label: 'Country code', value: 'US', pattern: '^[A-Z]{2}$' }],
    plaid: true, resolve: (_, x) => `${x.env}.plaid.com`,
    sign: ({ headers, body }, c, x) => ({ headers: { ...headers, 'PLAID-CLIENT-ID': x.clientId, 'PLAID-SECRET': c.clientSecret }, body: JSON.stringify({ ...JSON.parse(body || '{}'), access_token: c.token }) }),
    allowed: (m, u) => m === 'POST' && /^\/(accounts\/get|accounts\/balance\/get|transactions\/(get|sync|recurring\/get)|liabilities\/get)$/.test(u.pathname),
    reads: () => true,
    guide: 'Plaid, read-only. Always POST with a JSON body; access is added for you. /accounts/get {} for accounts, cards and balances ; /transactions/get {"start_date":"YYYY-MM-DD","end_date":"YYYY-MM-DD","options":{"count":100,"offset":0}} ; /liabilities/get {} for card payments due. Avoid /accounts/balance/get, which costs extra, unless live balances are needed.',
  },
  github: {
    name: 'GitHub', mark: 'Gi', about: 'Read code and issues, and open issues and pull requests.', host: 'api.github.com',
    link: 'https://github.com/settings/personal-access-tokens/new', steps: ['Create a fine-grained token for only the repositories agents need.'],
    fields: [token('Token', 'github_pat_…')], test: '/user', account: r => r.login,
    guide: 'GitHub REST API. GET /user/repos ; GET /repos/OWNER/REPO/issues ; GET /search/code?q= ; POST /repos/OWNER/REPO/issues',
  },
  slack: {
    name: 'Slack', mark: 'Sl', about: 'Read channels and post messages.', host: 'slack.com',
    link: 'https://api.slack.com/apps', steps: ['Create an app, add the bot permissions channels:read, channels:history and chat:write, then install it.', 'Copy the bot token.'],
    fields: [token('Bot token', 'xoxb-…')], test: '/api/auth.test', account: r => r.team,
    reads: (m, u) => isGet(m) && /\/api\/[\w.]+\.(list|info|history|replies|members|test)$/.test(u.pathname),
    guide: 'Slack Web API. GET /api/conversations.list ; GET /api/conversations.history?channel=ID ; POST /api/chat.postMessage {"channel":"ID","text":""}',
  },
  whatsapp: {
    name: 'WhatsApp Business', mark: 'Wa', about: 'Send messages from a WhatsApp Business number. WhatsApp does not let apps read or send from a personal account.', host: 'graph.facebook.com',
    link: 'https://developers.facebook.com/apps', steps: ['Create a Business app and add WhatsApp.', 'Copy the phone number ID, and a system user token.'],
    fields: [{ id: 'phone', label: 'Phone number ID', pattern: '^\\d{5,20}$' }, token('Access token')],
    test: x => `/v23.0/${x.phone}`, account: r => r.display_phone_number, reads: metaRead, allowed: (_, u) => !/access_token/i.test(u.pathname),
    guide: x => `WhatsApp Cloud API. POST /v23.0/${x.phone}/messages {"messaging_product":"whatsapp","to":"NUMBER","type":"text","text":{"body":""}}. Received messages cannot be read. Outside 24 hours of the person's last message, only approved templates can be sent.`,
  },
  telegram: {
    name: 'Telegram', mark: 'Te', about: 'Send and read messages through a bot you create.', host: 'api.telegram.org',
    link: 'https://t.me/BotFather', steps: ['Message BotFather, send /newbot and copy the token.', 'Send your new bot a message so that it can reply to you.'],
    fields: [{ ...token('Bot token', '123456:ABC…'), pattern: '^\\d+:[\\w-]+$' }], test: '/getMe', account: r => r.result && `@${r.result.username}`,
    sign: ({ url, headers, body }, c) => { const u = new URL(url); u.pathname = `/bot${c.token}${u.pathname}`; return { url: u, headers, body }; },
    // Telegram accepts GET for everything, including sending, so the method name decides.
    reads: (_, u) => /^\/get[a-z]+$/i.test(u.pathname), allowed: (_, u) => /^\/[a-z]+$/i.test(u.pathname) && !/token/i.test(u.pathname),
    guide: 'Telegram Bot API; the token is added for you, so paths are just /METHOD. GET /getUpdates shows recent messages and chat ids ; POST /sendMessage {"chat_id":"","text":""}',
  },
  signal: {
    name: 'Signal', mark: 'Si', about: 'Signal has no official way to connect apps. This works through signal-cli-rest-api, an unofficial bridge that you run yourself.',
    link: 'https://github.com/bbernhard/signal-cli-rest-api', steps: ['Run the bridge behind HTTPS with a bearer token, and link it to your phone.'],
    fields: [{ id: 'host', label: 'Bridge address', placeholder: 'signal.example.com', pattern: '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\\d{1,5})?$' }, { id: 'number', label: 'Your Signal number', placeholder: '+15550100000', pattern: '^\\+\\d{6,15}$' }, token('Bridge token')],
    resolve: (_, x) => x.host, test: '/v1/about', account: (_, x) => x.number,
    guide: x => `signal-cli-rest-api. GET /v1/receive/${encodeURIComponent(x.number)} returns new messages once ; POST /v2/send {"number":"${x.number}","recipients":["NUMBER"],"message":""}`,
  },
  instagram: {
    name: 'Instagram', mark: 'In', about: 'Read your posts and comments, and publish. Works with business and creator accounts only.', host: 'graph.instagram.com',
    link: 'https://developers.facebook.com/apps', steps: ['Create an app, then open Instagram, API setup with Instagram business login.', 'Choose Generate token beside your account and copy it.'],
    fields: [token('Access token')], test: '/v27.0/me?fields=user_id,username', account: r => (r.data?.[0] ?? r).username && `@${(r.data?.[0] ?? r).username}`,
    sign: ({ url, headers, body }, c) => { const u = new URL(url); u.searchParams.set('access_token', c.token); return { url: u, headers, body }; },
    reads: metaRead, allowed: (_, u) => !/access_token/i.test(u.pathname),
    renew: { afterDays: 30, path: '/refresh_access_token?grant_type=ig_refresh_token' }, // tokens last 60 days
    guide: 'Instagram API. GET /v27.0/me/media?fields=id,caption,permalink,timestamp,like_count ; GET /v27.0/MEDIA_ID/comments ; to publish, POST /v27.0/me/media {"image_url":"","caption":""} then POST /v27.0/me/media_publish {"creation_id":""}',
  },
  tiktok: {
    name: 'TikTok', mark: 'Ti', about: 'See your profile and how your videos are doing.', host: 'open.tiktokapis.com',
    link: 'https://developers.tiktok.com/apps', steps: ['Create an app and add Login Kit with the scopes user.info.basic and video.list.', 'Add the return address below as a redirect. TikTok requires https.'],
    fields: oauthFields('Client key'), https: true,
    oauth: { authorize: 'https://www.tiktok.com/v2/auth/authorize/', token: 'https://open.tiktokapis.com/v2/oauth/token/', scope: 'user.info.basic,video.list', idParam: 'client_key', pkce: false },
    test: '/v2/user/info/?fields=open_id,display_name', account: r => r.data?.user?.display_name,
    reads: (m, u) => isGet(m) || /^\/v2\/video\/(list|query)\/$/.test(u.pathname), allowed: (_, u) => !u.pathname.startsWith('/v2/oauth'),
    guide: 'TikTok API v2. GET /v2/user/info/?fields=display_name,avatar_url ; POST /v2/video/list/?fields=id,title,create_time,view_count,like_count,share_url {"max_count":20}',
  },
  aws: {
    name: 'AWS', mark: 'Aw', about: 'Look up resources across your AWS account, and change them with your approval.',
    link: 'https://console.aws.amazon.com/iam/home#/users', steps: ['Create an IAM user for Dispatch. Start with the ReadOnlyAccess policy.', 'Create an access key for it.'],
    fields: [{ id: 'keyId', label: 'Access key ID', placeholder: 'AKIA…', pattern: '^[A-Z0-9]{16,128}$' }, { id: 'secretKey', label: 'Secret access key', secret: true }, { id: 'region', label: 'Region', value: 'us-east-1', pattern: '^[a-z]{2}(-[a-z]+)+-\\d$' }],
    ...(() => {
      const GLOBAL = ['iam', 'route53', 'cloudfront'], NAMES = { email: 'ses' };
      const serviceOf = u => u.hostname.split('.')[0], action = u => u.searchParams.get('Action');
      return {
        locate(path, x) {
          const m = /^\/([a-z0-9-]+)(?:\/(.*)|(\?.*))?$/s.exec(path);
          if (!m) throw new Error('path must start with the service, for example /ec2/?Action=DescribeInstances&Version=2016-11-15');
          return new URL(`https://${m[1]}${GLOBAL.includes(m[1]) ? '' : `.${x.region}`}.amazonaws.com/${m[2] ?? m[3] ?? ''}`);
        },
        sign: ({ method, url, headers, body }, c, x) => {
          const s = serviceOf(url), type = body ? headers['content-type'] : undefined;
          const r = signAws({ method, url, body, type, service: NAMES[s] ?? s, region: GLOBAL.includes(s) ? 'us-east-1' : x.region, keyId: x.keyId, secret: c.secretKey });
          return { url: r.url, headers: { ...headers, ...r.headers }, body };
        },
        // Query APIs can change things with GET, so the action name decides.
        reads: (m, u) => {
          const named = [...u.searchParams.keys()].filter(k => k.toLowerCase() === 'action');
          return isGet(m) && (!named.length || (named.length === 1 && /^(Describe|List|Get|Lookup|Search)/.test(action(u) ?? '')));
        },
        allowed: (_, u) => !(serviceOf(u).startsWith('sts') && action(u) !== 'GetCallerIdentity'), // never hand out new credentials
      };
    })(),
    test: '/sts/?Action=GetCallerIdentity&Version=2011-06-15', account: (r, x) => `${/<Account>(\d+)</.exec(r.text)?.[1] ?? r.GetCallerIdentityResponse?.GetCallerIdentityResult?.Account ?? ''} · ${x.region}`,
    guide: 'AWS, signed for you. The path starts with the service: GET /ec2/?Action=DescribeInstances&Version=2016-11-15 ; GET /s3/ lists buckets ; GET /s3/BUCKET?list-type=2 ; GET /lambda/2015-03-31/functions/ . Query and REST services work; services that need an X-Amz-Target header, such as DynamoDB, do not.',
  },
  // One click: these publish their own tools and let any app sign in (Model Context Protocol). Their own
  // description of each tool says whether it only reads; everything else waits for approval.
  notion: { name: 'Notion', mark: 'No', about: 'Search, read and write your pages.', mcp: 'https://mcp.notion.com/mcp' },
  linear: { name: 'Linear', mark: 'Li', about: 'Issues, projects and cycles.', mcp: 'https://mcp.linear.app/mcp' },
  atlassian: { name: 'Jira and Confluence', mark: 'Ji', about: 'Issues and pages.', mcp: 'https://mcp.atlassian.com/v2/mcp' },
  stripe: { name: 'Stripe', mark: 'St', about: 'Payments, customers and invoices.', mcp: 'https://mcp.stripe.com' },
  paypal: { name: 'PayPal', mark: 'Pa', about: 'Invoices, transactions and disputes.', mcp: 'https://mcp.paypal.com/mcp' },
  square: { name: 'Square', mark: 'Sq', about: 'Sales, customers and catalog.', mcp: 'https://mcp.squareup.com/mcp' },
  intercom: { name: 'Intercom', mark: 'In', about: 'Customer conversations.', mcp: 'https://mcp.intercom.com/mcp' },
  canva: { name: 'Canva', mark: 'Ca', about: 'Find and create designs.', mcp: 'https://mcp.canva.com/mcp' },
  webflow: { name: 'Webflow', mark: 'We', about: 'Sites, pages and content.', mcp: 'https://mcp.webflow.com/mcp' },
  vercel: { name: 'Vercel', mark: 'Ve', about: 'Projects, deployments and logs.', mcp: 'https://mcp.vercel.com' },
  sentry: { name: 'Sentry', mark: 'Se', about: 'Errors and performance.', mcp: 'https://mcp.sentry.dev/mcp' },
  connector: {
    name: 'Another connector', mark: '+', about: 'Any app with a connector address (MCP). Dispatch cannot vouch for it, so every action it takes waits for your approval.',
    link: 'https://modelcontextprotocol.io/docs/getting-started/intro', steps: ['Find the connector address in the app’s help pages.'],
    fields: [{ id: 'url', label: 'Connector address', placeholder: 'https://mcp.example.com/mcp', pattern: '^https://[^\\s]+$' }],
  },
};

/** What the browser needs to draw the connect dialogs. */
export const publicCatalog = Object.entries(CATALOG).map(([id, c]) => ({ id, name: c.name, mark: c.mark, about: c.about, link: c.link, steps: c.steps ?? [], fields: c.fields ?? [], quick: !!c.mcp, oauth: !!c.oauth, plaid: !!c.plaid, https: !!c.https }));

/** The address of a connector, or undefined for an app reached through its plain API. */
export const connectorOf = (service, x) => CATALOG[service]?.mcp ?? (service === 'connector' ? x.url : undefined);

const value = (v, x) => (typeof v === 'function' ? v(x) : v);
export const guideOf = (c, x) => value(c.guide, x);
export const testOf = (c, x) => value(c.test, x);

/** The address a call goes to, with no credentials in it. Refuses to leave the app's own host. */
export function locate(c, x, path) {
  if (!String(path).startsWith('/')) throw new Error('path must start with /');
  if (c.locate) return c.locate(path, x);
  const base = `https://${c.resolve ? c.resolve(path, x) : c.host}`, url = new URL(path, base);
  if (url.origin !== new URL(base).origin) throw new Error(`path must stay on ${new URL(base).host}`);
  return url;
}
export const isRead = (c, method, url) => (c.reads ? c.reads(method, url) : isGet(method));
export const isAllowed = (c, method, url) => !c.allowed || c.allowed(method, url);
export const signed = (c, req, cred, x) => {
  const r = { ...req, headers: { ...req.headers, ...c.headers } };
  return { ...r, ...(c.sign ? c.sign(r, cred, x) : { headers: { ...r.headers, authorization: `Bearer ${cred.token}` } }) };
};
