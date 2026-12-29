/* Crisp minimal inline SVG icons (zero external CDN requests) */

const base = (inner, viewBox = '0 0 24 24', sw = 1.9) =>
  `<svg viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

export const icons = {
  phone: () => base('<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18h2"/>'),
  tablet: () => base('<rect x="4.5" y="2.5" width="15" height="19" rx="2.5"/><path d="M11 18h2"/>'),
  laptop: () => base('<rect x="4" y="4.5" width="16" height="11" rx="2"/><path d="M2.5 18.5h19"/>'),
  desktop: () => base('<rect x="3" y="3.5" width="18" height="12.5" rx="2"/><path d="M8 20.5h8M12 16v4.5"/>'),

  qr: () => base('<rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20h1"/>'),
  history: () => base('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7.5V12l3 2"/>'),
  text: () => base('<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H9l-4 4v-4.5"/> <path d="M8 8.5h8M8 12h5"/>'),
  upload: () => base('<path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5"/><path d="M4 16v2.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V16"/>'),
  download: () => base('<path d="M12 4v12m0 0-4.5-4.5M12 16l4.5-4.5"/><path d="M4 16v2.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V16"/>'),
  close: () => base('<path d="M18 6 6 18M6 6l12 12"/>', '0 0 24 24', 2.2),
  check: () => base('<path d="M5 12.5 10 17.5 19.5 6.5"/>', '0 0 24 24', 2.6),
  copy: () => base('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  dice: () => base('<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><circle cx="8.5" cy="8.5" r="1" fill="currentColor"/><circle cx="15.5" cy="8.5" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="8.5" cy="15.5" r="1" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1" fill="currentColor"/>'),
  install: () => base('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 8v5.5m0 0-2.5-2.5M12 13.5l2.5-2.5M8 20h8"/>'),
  send: () => base('<path d="m21 3-9.5 18-2.8-7.7L1 10.5 21 3Z"/><path d="M21 3 8.7 13.3"/>'),
  file: () => base('<path d="M14 2.5H7a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L14 2.5Z"/><path d="M14 2.5v5h5"/>'),
};

export function deviceIcon(type) {
  if (type === 'phone') return icons.phone();
  if (type === 'tablet') return icons.tablet();
  if (type === 'laptop') return icons.laptop();
  return icons.desktop();
}
