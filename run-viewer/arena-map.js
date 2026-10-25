// A plain top-down grid of block coordinates for the run viewer's evaluator maps: x grows east (right), z grows south (down).
globalThis.ArenaMap = (() => {
  const LABEL_EVERY = 8, MIN_SPAN = 16;

  function bounds(regions, points) {
    const xs = [], zs = [];

    for (const r of regions) {
      xs.push(r[0], r[3] + 1); zs.push(r[2], r[5] + 1);
    }

    for (const p of points) {
      xs.push(Math.floor(p.x), Math.floor(p.x) + 1); zs.push(Math.floor(p.z), Math.floor(p.z) + 1);
    }

    if (!xs.length) return { x0: 0, z0: 0, x1: MIN_SPAN, z1: MIN_SPAN };

    const span = (lo, hi) => {
      const grow = Math.max(2, Math.ceil((MIN_SPAN - (hi - lo)) / 2));

      return [lo - grow, hi + grow];
    };

    const [x0, x1] = span(Math.min(...xs), Math.max(...xs)), [z0, z1] = span(Math.min(...zs), Math.max(...zs));

    return { x0, z0, x1, z1 };
  }

  function frame(canvas, box) {
    const ratio = devicePixelRatio || 1, width = canvas.clientWidth, height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const margin = 26;
    const cell = Math.min((width - margin - 14) / (box.x1 - box.x0), (height - margin - 6) / (box.z1 - box.z0));
    const left = margin + (width - margin - 14 - cell * (box.x1 - box.x0)) / 2, top = margin + (height - margin - 6 - cell * (box.z1 - box.z0)) / 2;
    const map = { ctx, cell, box, x: bx => left + (bx - box.x0) * cell, z: bz => top + (bz - box.z0) * cell };
    map.toBlock = (px, py) => ({ x: box.x0 + (px - left) / cell, z: box.z0 + (py - top) / cell });
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0e0e12'; ctx.fillRect(map.x(box.x0), map.z(box.z0), cell * (box.x1 - box.x0), cell * (box.z1 - box.z0));
    ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.fillStyle = '#85858e';

    for (let x = box.x0; x <= box.x1; x++) {
      const major = x % LABEL_EVERY === 0;

      if (!major && cell < 5) continue;
      ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(x), map.z(box.z0)); ctx.lineTo(map.x(x), map.z(box.z1)); ctx.stroke();

      if (major && x !== box.x0) { ctx.textAlign = 'center'; ctx.fillText(x, map.x(x), map.z(box.z0) - 6); }
    }

    for (let z = box.z0; z <= box.z1; z++) {
      const major = z % LABEL_EVERY === 0;

      if (!major && cell < 5) continue;
      ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(box.x0), map.z(z)); ctx.lineTo(map.x(box.x1), map.z(z)); ctx.stroke();

      if (major && z !== box.z0) { ctx.textAlign = 'right'; ctx.fillText(z, map.x(box.x0) - 4, map.z(z) + 3); }
    }

    ctx.textAlign = 'right'; ctx.fillStyle = '#c792ea'; ctx.fillText('z╲x', map.x(box.x0) - 4, map.z(box.z0) - 6);

    return map;
  }

  function region(map, r) {
    const { ctx } = map;
    ctx.save();
    const { box } = map; ctx.beginPath(); ctx.rect(map.x(box.x0), map.z(box.z0), (box.x1 - box.x0) * map.cell, (box.z1 - box.z0) * map.cell); ctx.clip();
    ctx.setLineDash([5, 4]); ctx.strokeStyle = '#4a3560'; ctx.lineWidth = 1.5;
    ctx.strokeRect(map.x(r[0]), map.z(r[2]), (r[3] + 1 - r[0]) * map.cell, (r[5] + 1 - r[2]) * map.cell);
    ctx.restore();
  }

  return { bounds, frame, region };
})();
