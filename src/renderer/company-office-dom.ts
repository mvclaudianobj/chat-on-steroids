// Reconcile a projected office without replacing rooms or stable employee nodes.
// The next tree is detached: it never becomes the live office wholesale.
function nodeKey(node: Element): string | null {
  const el = node as HTMLElement;
  if (el.dataset.roomKey) return `room:${el.dataset.roomKey}`;
  if (el.dataset.seat) return `seat:${el.dataset.seat}`;
  if (el.classList.contains('manager')) return 'manager';
  if (el.id) return `id:${el.id}`;
  for (const name of ['company-room-head', 'company-desks', 'company-rest-list',
    'company-rest-empty', 'company-rest-demo']) {
    if (el.classList.contains(name)) return `class:${name}`;
  }
  return null;
}

function syncSeat(node: HTMLElement, fresh: HTMLElement): void {
  if (node.outerHTML === fresh.outerHTML) return;
  for (const attr of [...node.attributes])
    if (!fresh.hasAttribute(attr.name)) node.removeAttribute(attr.name);
  for (const attr of [...fresh.attributes])
    if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
  // The seat's original click/drop listeners stay on its root. Nested report
  // buttons are new nodes with new callbacks, so no stale requestId is retained.
  node.replaceChildren(...[...fresh.childNodes]);
}

export function reconcileCompanyOffice(office: HTMLElement, projected: HTMLElement): void {
  const oldSeats = new Map<string, HTMLElement>();
  for (const node of office.querySelectorAll<HTMLElement>('[data-seat]'))
    if (node.dataset.seat) oldSeats.set(node.dataset.seat, node);

  function reconcile(parent: HTMLElement, freshParent: HTMLElement): void {
    const expected = [...freshParent.children] as HTMLElement[];
    const existing = [...parent.children] as HTMLElement[];
    const keyed = new Map(existing.map(node => [nodeKey(node), node] as const)
      .filter(([key]) => key !== null));
    const wanted = new Set<HTMLElement>();
    expected.forEach((fresh, index) => {
      const key = nodeKey(fresh);
      const seat = fresh.dataset.seat;
      const fromSeat = seat ? oldSeats.get(seat) : undefined;
      const retained = fromSeat && fromSeat.tagName === fresh.tagName ? fromSeat :
        key ? keyed.get(key) : existing[index];
      let node = retained && retained.tagName === fresh.tagName ? retained : fresh;
      if (node === fresh && key?.startsWith('room:')) {
        // A room was created while an actor moved out of another room.
        // Populate the new shell using the global seat map, not a copied actor.
        node = fresh.cloneNode(false) as HTMLElement;
        reconcile(node, fresh);
      } else if (node !== fresh) {
        if (seat || fresh.classList.contains('manager')) {
          syncSeat(node, fresh);
        } else if (nodeKey(node) === key && key && (
          key.startsWith('room:') || key === 'class:company-desks' ||
          key === 'class:company-rest-list'
        )) {
          reconcile(node, fresh);
        } else if (node.outerHTML !== fresh.outerHTML) {
          node = fresh;
        }
      }
      if (parent.children[index] !== node)
        parent.insertBefore(node, parent.children[index] ?? null);
      wanted.add(node);
    });
    for (const node of [...parent.children])
      if (!wanted.has(node as HTMLElement)) node.remove();
  }
  reconcile(office, projected);
}
