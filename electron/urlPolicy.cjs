const TRUSTED_PROD_ORIGINS = new Set([
  'https://tbs.atriowings.in',
  'https://textilebilling.atriowings.in',
]);

function isLocalHostname(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname.startsWith('192.168.') ||
    hostname.startsWith('10.')
  );
}

function isTrustedAppUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    if (TRUSTED_PROD_ORIGINS.has(parsed.origin)) return true;
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalHostname(parsed.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isRazorpayUrl(parsed) {
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'razorpay.com' || host.endsWith('.razorpay.com');
}

function isValidatedUpiIntent(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'upi:') return false;
    const pa = parsed.searchParams.get('pa');
    return Boolean(pa && /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(pa));
  } catch {
    return false;
  }
}

function classifyPopupUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 'deny';
  if (rawUrl === 'about:blank') return 'payment_window';
  if (isValidatedUpiIntent(rawUrl)) return 'external_upi';
  try {
    const parsed = new URL(rawUrl);
    if (isRazorpayUrl(parsed)) return 'payment_window';
    if (parsed.protocol === 'https:' && parsed.hostname === 'api.whatsapp.com') return 'external_safe';
    return 'deny';
  } catch {
    return 'deny';
  }
}

function isAllowedPaymentWindowUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (rawUrl === 'about:blank') return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (isValidatedUpiIntent(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

module.exports = {
  isLocalHostname,
  isTrustedAppUrl,
  classifyPopupUrl,
  isAllowedPaymentWindowUrl,
  isSafeExternalUrl,
};

