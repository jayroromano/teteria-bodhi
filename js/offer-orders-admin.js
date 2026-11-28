(() => {
  const list = document.querySelector('#offer-orders-list');
  const status = document.querySelector('#offer-orders-status');
  const price = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
  let busy = false;

  async function request(body) {
    const response = await fetch('/api/offer-orders?admin=1', {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'No se pudo acceder a los pedidos.');
    return data;
  }

  function row(item) {
    const entry = document.createElement('li');
    const name = document.createElement('strong');
    const details = document.createElement('p');
    const expired = Date.parse(item.expires_at) <= Date.now();
    const payment = item.paid_at ? 'Pagado de prueba' : expired ? 'Caducado' : 'Pendiente';
    const state = item.redeemed_at ? `${payment} · Canjeado` : payment;
    name.textContent = `${item.offer_name} · ${price.format(item.amount_cents / 100)}`;
    details.textContent = `${state} · Pedido ${item.id.slice(0, 8)} · ${item.email}`;
    entry.append(name, details);
    if (item.paid_at && !item.redeemed_at) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'offer-secondary';
      button.textContent = 'Ver QR y código';
      const result = document.createElement('div');
      result.className = 'offer-ticket';
      result.setAttribute('role', 'status');
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await window.bodhiOfferRedeem.showTicket(item.id, result);
        } catch (error) {
          result.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      entry.append(button, result);
    } else if (!item.paid_at && !expired) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'offer-secondary';
      button.textContent = 'Simular pago';
      button.addEventListener('click', () => run(item.id));
      entry.append(button);
    }
    return entry;
  }

  async function run(id) {
    if (busy) return;
    busy = true;
    list.querySelectorAll('button').forEach(button => { button.disabled = true; });
    status.textContent = id ? 'Simulando el pago…' : 'Cargando pedidos de prueba…';
    try {
      if (id) {
        await request({ id });
        document.dispatchEvent(new Event('bodhi:offers-open'));
      }
      const { items } = await request();
      list.replaceChildren(...items.map(row));
      status.textContent = id ? 'Pago de prueba confirmado.' : items.length ? '' : 'Todavía no hay pedidos de prueba.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      list.querySelectorAll('button').forEach(button => { button.disabled = false; });
      busy = false;
    }
  }

  document.querySelector('#admin-redeem-form').addEventListener('bodhi:redeemed', () => run());
  document.addEventListener('bodhi:offers-open', () => run());
})();
