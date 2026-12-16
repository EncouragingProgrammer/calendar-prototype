// Un-hides the header Admin Queue link only when an active reviewer session exists.
async function syncAdminNavLink() {
  const link = document.getElementById('nav-admin-link');
  if (!link) return;
  try {
    const res = await fetch('/api/session', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) return;
    const data = await res.json();
    link.hidden = !Boolean(data && data.authenticated);
  } catch {
    // Keep the link hidden when session status cannot be checked.
  }
}

syncAdminNavLink();
