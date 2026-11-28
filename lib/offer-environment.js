const stagingUrl = 'https://zvfmlxxkspfsrhrlpuwg.supabase.co';

function isOfferPreview() {
  return process.env.VERCEL_ENV === 'preview' ||
    (!process.env.VERCEL && !process.env.VERCEL_ENV && process.env.NODE_ENV !== 'production');
}

function hasOfferStagingAccess() {
  return isOfferPreview() && process.env.SUPABASE_URL === stagingUrl &&
    Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY);
}

module.exports = { isOfferPreview, hasOfferStagingAccess };
