// Keep popups outside the scaled app root without scroll locking the body.
export function getPortalRoot(): HTMLElement {
  const existing = document.getElementById("neos-portal-root");
  if (existing) return existing;

  const root = document.createElement("div");
  root.id = "neos-portal-root";
  document.body.appendChild(root);
  return root;
}
