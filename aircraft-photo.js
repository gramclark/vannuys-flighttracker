((root) => {
  "use strict";

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));

  function isProviderUrl(value, domains) {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password &&
        domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
    } catch {
      return false;
    }
  }

  function parse(payload) {
    if (!payload || !Array.isArray(payload.photos)) throw new Error("Invalid photo API response");
    const photo = payload.photos[0];
    if (!photo) return null;
    const imageUrl = [photo.thumbnail_large?.src, photo.thumbnail?.src].find((url) =>
      isProviderUrl(url, ["planespotters.net", "plnspttrs.net"]));
    if (!imageUrl || !isProviderUrl(photo.link, ["planespotters.net"])) {
      throw new Error("Photo API returned an invalid photo URL");
    }
    return {
      imageUrl,
      link: photo.link,
      photographer: typeof photo.photographer === "string" && photo.photographer.trim() ?
        photo.photographer.trim() : "PHOTOGRAPHER NOT LISTED"
    };
  }

  function render(photo, aircraftName) {
    return `<figure><a href="${escapeHtml(photo.link)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(photo.imageUrl)}" alt="Aircraft photo of ${escapeHtml(aircraftName)}"></a><figcaption><span>PHOTO: ${escapeHtml(photo.photographer)}</span><a href="${escapeHtml(photo.link)}" target="_blank" rel="noopener noreferrer">VIEW ORIGINAL · PLANESPOTTERS.NET</a></figcaption></figure>`;
  }

  function renderStatus(message) {
    return `<p class="aircraft-photo-status">${escapeHtml(message)}</p>`;
  }

  root.VNYAircraftPhoto = Object.freeze({ parse, render, renderStatus });
})(typeof window === "undefined" ? globalThis : window);
