(() => {
  const nav = document.querySelector('#offers-admin-nav');
  const enabled = document.querySelector('#offers-enabled');
  const newOffer = document.querySelector('#offers-new');
  const form = document.querySelector('#offer-form');
  const fields = form.elements;
  const status = document.querySelector('#offers-status');
  const list = document.querySelector('#offer-list');
  const price = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
  let editing = null;
  let initialStock;
  let busy = false;

  async function request(query, method = 'GET', body) {
    const response = await fetch(`/api/offers?admin=1${query}`, {
      method,
      headers: { 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || 'No se pudieron cargar las ofertas.');
    return payload;
  }

  function edit(item = null) {
    editing = item?.id || null;
    initialStock = item?.stock;
    form.reset();
    document.querySelector('#offer-form-title').textContent = editing ? 'Editar oferta' : 'Nueva oferta';
    if (item) {
      fields.name.value = item.name;
      fields.description.value = item.description;
      fields.original.value = (item.original_cents / 100).toFixed(2).replace('.', ',');
      fields.promo.value = (item.promo_cents / 100).toFixed(2).replace('.', ',');
      fields.stock.value = item.stock ?? '';
      fields.position.value = item.position;
      fields.active.checked = item.active;
      if (item.expires_at) {
        const date = new Date(item.expires_at);
        const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
        fields.expires.value = local.toISOString().slice(0, 16);
      }
    }
    form.hidden = false;
    fields.name.focus();
  }

  function action(label, handler) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'offer-secondary';
    button.textContent = label;
    button.addEventListener('click', () => {
      if (!busy) handler();
    });
    return button;
  }

  function row(item) {
    const entry = document.createElement('li');
    if (item.has_image) {
      const photo = document.createElement('img');
      photo.src = `/api/offers?admin=1&id=${encodeURIComponent(item.id)}`;
      photo.alt = '';
      photo.loading = 'lazy';
      entry.append(photo);
    }
    const title = document.createElement('strong');
    title.textContent = item.name;
    const details = document.createElement('p');
    const state = item.expires_at && Date.parse(item.expires_at) <= Date.now() ? 'Caducada'
      : item.stock === 0 ? 'Agotada' : item.active ? 'Activa' : 'Inactiva';
    const stock = item.stock === null ? 'Sin límite' : `${item.stock} unidades`;
    details.textContent = `${state} · ${price.format(item.promo_cents / 100)} · ${stock} · Orden ${item.position}`;
    const buttons = document.createElement('div');
    buttons.className = 'offers-actions';
    const id = `&id=${encodeURIComponent(item.id)}`;
    buttons.append(
      action('Editar', () => edit(item)),
      action(item.active ? 'Desactivar' : 'Activar', () => run(() => request(`${id}&active=1`, 'PATCH', { active: !item.active }))),
      action('Duplicar', () => run(() => request(`${id}&duplicate=1`, 'POST', {}))),
      action('Eliminar', () => {
        if (window.confirm(`¿Eliminar «${item.name}»?`)) run(() => request(id, 'DELETE'));
      })
    );
    entry.append(title, details, buttons);
    return entry;
  }

  async function reload() {
    const data = await request('');
    enabled.checked = data.enabled;
    list.replaceChildren(...data.items.map(row));
    status.textContent = data.items.length ? '' : 'Todavía no hay ofertas.';
  }

  async function run(operation = null) {
    if (busy) return;
    busy = true;
    enabled.disabled = true;
    newOffer.disabled = true;
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    status.textContent = operation ? 'Guardando…' : 'Cargando ofertas…';
    let loaded = false;
    try {
      if (operation) await operation();
      await reload();
      loaded = true;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      enabled.disabled = newOffer.disabled = !loaded && !operation;
      submit.disabled = false;
      busy = false;
    }
  }

  async function jpeg(file) {
    if (file.size > 15000000) throw new Error('Elige una fotografía de menos de 15 MB.');
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 1080 / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const encoded = canvas.toDataURL('image/jpeg', .76).split(',')[1];
      if (!encoded || encoded.length > 480000) throw new Error('La fotografía comprimida supera 360 KB.');
      return encoded;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function cents(value) {
    const input = value.trim();
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(input)) throw new Error('Introduce precios con un máximo de dos decimales.');
    return Math.round(Number(input.replace(',', '.')) * 100);
  }

  document.addEventListener('bodhi:offers-open', () => run());
  newOffer.addEventListener('click', () => edit());
  document.querySelector('#offer-cancel').addEventListener('click', () => { form.hidden = true; });
  enabled.addEventListener('change', () => {
    const checked = enabled.checked;
    enabled.checked = !checked;
    run(() => request('&section=1', 'PATCH', { enabled: checked }));
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const id = editing;
    run(async () => {
      const record = {
        name: fields.name.value,
        description: fields.description.value,
        original_cents: cents(fields.original.value),
        promo_cents: cents(fields.promo.value),
        stock: fields.stock.value === '' ? null : Number(fields.stock.value),
        position: Number(fields.position.value),
        active: fields.active.checked,
        expires_at: fields.expires.value ? new Date(fields.expires.value).toISOString() : null
      };
      if (id) record.expected_stock = initialStock;
      const photo = fields.photo.files[0];
      if (photo) record.image_jpeg = await jpeg(photo);
      await request(id ? `&id=${encodeURIComponent(id)}` : '', id ? 'PATCH' : 'POST', record);
      form.hidden = true;
    });
  });

  fetch('/api/offers?available=1')
    .then(response => response.ok ? response.json() : null)
    .then(data => { nav.hidden = !data?.available; })
    .catch(() => {});
})();
