(() => {
  const { request, setupManual } = window.bodhiOfferRedeem;
  const login = document.querySelector('#staff-login');
  const scanner = document.querySelector('#staff-scan');
  const status = document.querySelector('#staff-status');
  const camera = document.querySelector('#staff-camera');
  const video = document.querySelector('#staff-video');
  const form = document.querySelector('#staff-redeem-form');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let stream;
  let decoder;

  function stop() {
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    video.srcObject = null;
    video.hidden = true;
    camera.textContent = 'Activar cámara';
  }

  function frame() {
    if (!stream) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 640 / video.videoWidth);
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      const found = window.jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
      if (found && /^BODHI-TEST:[a-f0-9-]{36}$/i.test(found.data)) {
        form.elements.value.value = found.data;
        status.textContent = 'QR leído. Pulsa «Confirmar canje de prueba».';
        stop();
        return;
      }
    }
    setTimeout(frame, 125);
  }

  function loadDecoder() {
    if (!decoder) {
      decoder = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/api/offer-redeem?scanner=1';
        script.onload = () => window.jsQR ? resolve() : reject(new Error('No se pudo cargar el lector QR.'));
        script.onerror = () => reject(new Error('No se pudo cargar el lector QR.'));
        document.head.append(script);
      }).catch(error => { decoder = null; throw error; });
    }
    return decoder;
  }

  function show(authenticated) {
    login.hidden = authenticated;
    scanner.hidden = !authenticated;
    status.textContent = authenticated ? 'Sesión de personal iniciada.' : 'Acceso para el personal de Bodhi.';
    if (!authenticated) stop();
  }

  request().then(data => {
    if (!data.configured) {
      status.textContent = 'Falta configurar la contraseña de canje de pruebas.';
      return;
    }
    show(data.authenticated);
  }).catch(error => { status.textContent = error.message; });

  login.addEventListener('submit', async event => {
    event.preventDefault();
    const button = login.querySelector('button');
    button.disabled = true;
    try {
      const data = await request({ action: 'login', password: login.elements.password.value });
      login.reset();
      show(data.authenticated);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector('#staff-logout').addEventListener('click', async () => {
    try {
      await request({ action: 'logout' });
      form.reset();
      form.querySelector('[role="status"]').textContent = '';
      show(false);
    } catch (error) {
      status.textContent = error.message;
    }
  });

  setupManual(form, false);
  camera.addEventListener('click', async () => {
    if (stream) return stop();
    camera.disabled = true;
    try {
      await loadDecoder();
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      video.srcObject = stream;
      video.hidden = false;
      await video.play();
      camera.textContent = 'Parar cámara';
      status.textContent = 'Acerca el QR a la cámara.';
      frame();
    } catch {
      stop();
      status.textContent = 'No se pudo usar la cámara. Introduce el código manualmente.';
    } finally {
      camera.disabled = false;
    }
  });
  window.addEventListener('pagehide', stop);
})();
