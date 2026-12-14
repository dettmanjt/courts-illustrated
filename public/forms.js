// Resize a photo in the browser to at most 1600px and re-encode as JPEG.
function shrink(file, max = 1600) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

document.querySelectorAll('form.ci-form:not([data-ready])').forEach((form) => {
    form.dataset.ready = '1';
    const pre = form.querySelector('[data-prefill]');
    const want = new URLSearchParams(location.search).get('builder');
    if (pre && want && pre.querySelector(`option[value="${CSS.escape(want)}"]`)) pre.value = want;
    const kind = form.querySelector('select[name=kind]');
    if (kind && new URLSearchParams(location.search).get('kind') === 'social') {
      kind.value = 'Add or update social links';
      const det = form.querySelector('[name=details]');
      if (det && !det.value) det.placeholder = 'Paste your profile links, one per line (Instagram, Facebook, TikTok, YouTube, LinkedIn).';
    }
    // Prefill named fields from the URL (?name=…&email=…) when the form asks for it.
    if (form.hasAttribute('data-prefill-query')) {
      const q = new URLSearchParams(location.search);
      for (const [k, v] of q) { const f = form.querySelector(`[name="${CSS.escape(k)}"]`); if (f && !f.value && f.type !== 'hidden') f.value = v; }
    }
    const page = form.querySelector('[name=page]');
    if (page) page.value = location.pathname;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const out = form.querySelector('.sent');
      const btn = form.querySelector('button[type=submit]');
      const data = Object.fromEntries(new FormData(form));
      // Join form: collect checkbox groups into comma lists.
      form.querySelectorAll('[data-group]').forEach((g) => {
        data[g.dataset.group] = [...g.querySelectorAll('input:checked')].map((i) => i.value).join(', ');
      });
      out.className = 'sent'; out.textContent = 'Sending…'; btn.disabled = true;
      try {
        for (const input of form.querySelectorAll('input[data-photos]')) {
          const max = Number(input.dataset.max || 4), size = Number(input.dataset.size || 1600);
          data[input.dataset.name || 'photos'] = await Promise.all([...input.files].slice(0, max).map((f) => shrink(f, size)));
        }
      } catch { out.className = 'sent err'; out.textContent = 'One of the photos could not be read. Try a JPG or PNG.'; btn.disabled = false; return; }
      try {
        const res = await fetch(form.dataset.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) throw new Error(body.error || 'Something went wrong. Please try again.');
        // Multi-step forms: go to the next step, carrying the listed fields along.
        if (form.dataset.next) {
          const q = new URLSearchParams({ welcome: '1' });
          for (const k of (form.dataset.carry || '').split(',')) if (data[k]) q.set(k, data[k]);
          location.href = `${form.dataset.next}?${q}`;
          return;
        }
        form.reset();
        out.textContent = form.dataset.done || 'Thanks. Your request is in, and someone will reach out soon.';
      } catch (err) {
        out.className = 'sent err'; out.textContent = err.message;
      } finally { btn.disabled = false; }
    });
  });
