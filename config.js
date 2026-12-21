// Configuration only. Never commit credentials or a populated .env file.
const required = (name) => {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`Missing configuration: ${name}`);
  return value;
};
const csv = (value) => (value || '').split(',').map(x => x.trim()).filter(Boolean);
const httpsUrl = (name) => {
  const url = new URL(required(name));
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`Invalid ${name}`);
  return url;
};
const publicLaunch = httpsUrl('PUBLIC_LAUNCH_URL');
if (!publicLaunch.pathname.endsWith('/launch') || publicLaunch.search || publicLaunch.hash) {
  throw new Error('PUBLIC_LAUNCH_URL must end in /launch and have no query or hash');
}
const canvas = httpsUrl('CANVAS_ORIGIN');
if (canvas.pathname !== '/' || canvas.search || canvas.hash) throw new Error('CANVAS_ORIGIN must be an origin');
const consumers = JSON.parse(required('LTI_CONSUMERS_JSON'));
if (!consumers || typeof consumers !== 'object' || Array.isArray(consumers) ||
    !Object.keys(consumers).length || Object.values(consumers).some(v => typeof v !== 'string' || !v.trim())) {
  throw new Error('LTI_CONSUMERS_JSON must map consumer keys to nonempty secrets');
}
const linkageOnly = process.env.LINKAGE_ONLY !== 'false';
const enableLegacyRoutes = process.env.ENABLE_LEGACY_ROUTES === 'true';
if (linkageOnly && enableLegacyRoutes) throw new Error('Legacy routes cannot be enabled in linkage-only mode');
const courseIds = csv(required('CANVAS_COURSE_IDS'));
if (!courseIds.length || courseIds.some(id => !/^\d+$/.test(id))) throw new Error('Invalid CANVAS_COURSE_IDS');
const config = Object.freeze({
  linkageTable: required('LINKAGE_TABLE'),
  publicLaunchUrl: publicLaunch.href,
  stagePrefix: publicLaunch.pathname.slice(0, -'/launch'.length),
  canvasOrigin: canvas.origin,
  canvasCourseIds: courseIds,
  canvasContextIds: csv(process.env.CANVAS_CONTEXT_IDS),
  deepLinkLessonId: required('DEEP_LINK_LESSON_ID'),
  linkageOnly,
  enableLegacyRoutes,
  frontendUrl: linkageOnly ? '' : httpsUrl('OATUTOR_FRONTEND_URL').href,
});
function getConsumerSecret(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(consumers, key) ? consumers[key] : undefined;
}
module.exports = { config, getConsumerSecret, SITE_NAME: process.env.SITE_NAME || 'OATutor', SESSION_SYSTEM: process.env.SESSION_SYSTEM || 'SEMESTER' };
