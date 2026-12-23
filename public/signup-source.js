// Tells the sign-up links where this visitor came from: a campaign link
// (?utm_source=, with ?utm_campaign= if set) or the hostname of the site that
// linked here. It is added to links as ?ref=, on to the next page and finally
// to the dashboard and the API, which keep it only if an account is created.
//
// Nothing is stored in the browser (see the privacy policy, section 9), so the
// links are what carries it. A plain file, not an Astro script: Astro inlines
// small scripts and the CSP in _headers blocks inline ones.
(() => {
  const APP_HOST = 'app.krakenkey.io';
  const API_HOST = 'api.krakenkey.io';
  const API_PATHS = ['/auth/register', '/auth/login'];

  // Same rules as normalizeSignupSource in KrakenKey/app, which has the last word.
  const clean = (value) =>
    (value ?? '')
      .slice(0, 256)
      .toLowerCase()
      .replace(/[^a-z0-9._/-]+/g, '-')
      .slice(0, 64)
      .replace(/^[-./_]+|[-./_]+$/g, '');

  const url = new URL(location.href);

  const fromReferrer = () => {
    try {
      const { protocol, hostname } = new URL(document.referrer);
      const own = hostname === url.hostname || hostname === 'krakenkey.io' || hostname.endsWith('.krakenkey.io');
      return protocol.startsWith('http') && !own ? clean(hostname.replace(/^www\./, '')) : '';
    } catch {
      return ''; // no referrer
    }
  };

  const utmSource = clean(url.searchParams.get('utm_source'));
  const utmCampaign = clean(url.searchParams.get('utm_campaign'));
  const source =
    clean(url.searchParams.get('ref')) ||
    clean(utmSource && utmCampaign ? `${utmSource}/${utmCampaign}` : utmSource) ||
    fromReferrer();

  // Keep ref out of the address bar, so a copied link doesn't carry it on.
  if (url.searchParams.has('ref')) {
    url.searchParams.delete('ref');
    history.replaceState(history.state, '', url);
  }
  if (!source) return;

  for (const link of document.querySelectorAll('a[href]')) {
    const target = new URL(link.href, location.href);
    const samePage = target.origin === location.origin && target.pathname === location.pathname;
    const carries =
      (target.origin === location.origin && !samePage) ||
      target.hostname === APP_HOST ||
      (target.hostname === API_HOST && API_PATHS.includes(target.pathname));
    if (!carries || target.searchParams.has('ref')) continue;
    target.searchParams.set('ref', source);
    link.href = target.href;
  }
})();
