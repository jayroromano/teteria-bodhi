(() => {
  async function request(body) {
    const response = await fetch('/api/offer-redeem', {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BodhiPreview' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Canje de prueba no disponible.');
    return data;
  }

  const expiration = new Intl.DateTimeFormat('es-ES', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Madrid'
  });
  const states = {
    pending: 'El pedido sigue pendiente de pago.',
    expired: 'El pedido o su código han caducado.',
    used: 'Este pedido ya se canjeó.'
  };

  async function showTicket(id, container) {
    container.textContent = 'Consultando pedido…';
    const result = await request({ action: 'ticket', id });
    if (result.state !== 'ready') {
      container.textContent = states[result.state];
      return result.state;
    }
    const code = document.createElement('strong');
    code.textContent = `Código de prueba: ${result.code}`;
    const image = document.createElement('img');
    image.src = result.image;
    image.alt = 'QR de canje de prueba';
    image.width = image.height = 240;
    const expires = document.createElement('p');
    expires.textContent = `Válido hasta el ${expiration.format(new Date(result.expires_at))} (hora de Jerez).`;
    container.replaceChildren(code, image, expires);
    return result.state;
  }

  function setupManual(form, admin) {
    const input = form.elements.value;
    const button = form.querySelector('[type="submit"]');
    const status = form.querySelector('[role="status"]');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      status.textContent = 'Validando…';
      try {
        const result = await request({ action: 'redeem', value: input.value, admin });
        status.textContent = `Canje de prueba confirmado · ${result.name}`;
        input.value = '';
        form.dispatchEvent(new Event('bodhi:redeemed'));
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
  }

  window.bodhiOfferRedeem = { request, showTicket, setupManual };
  const admin = document.querySelector('#admin-redeem-form');
  if (admin) setupManual(admin, true);
})();
