export function mapPointsToViewport(points, clip) {
  if (!Array.isArray(points) || points.length < 1 || points.length > 12) {
    throw new TypeError('points deve ser um array com 1 a 12 pontos');
  }

  if (!clip || !Number.isFinite(clip.x) || !Number.isFinite(clip.y)
    || clip.x < 0 || clip.y < 0 || !Number.isFinite(clip.width)
    || !Number.isFinite(clip.height) || clip.width <= 0 || clip.height <= 0) {
    throw new TypeError('clip deve ter origem finita não negativa e dimensões finitas positivas');
  }

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
      || point.x <= 0 || point.x >= 1000 || point.y <= 0 || point.y >= 1000) {
      throw new TypeError('Cada ponto deve ter coordenadas finitas estritamente entre 0 e 1000');
    }

    for (let j = 0; j < i; j++) {
      if (Math.hypot(point.x - points[j].x, point.y - points[j].y) <= 4) {
        throw new RangeError('Pontos devem estar separados por mais de 4 unidades normalizadas');
      }
    }
  }

  return points.map(({ x, y }) => ({
    x: clip.x + (x / 1000) * clip.width,
    y: clip.y + (y / 1000) * clip.height
  }));
}
