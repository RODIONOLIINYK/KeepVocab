export const navigateTo = (view, onNavigate, loc = globalThis.location) => loc.hash === `#${view}` ? onNavigate(view) : (loc.hash = view);
