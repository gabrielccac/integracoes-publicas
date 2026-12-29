export async function captureGridChallenge(frame) {
  let handles = [];
  let failureCode;
  let screenshotPending = false;
  const fail = code => {
    failureCode = code;
    throw new Error();
  };
  const validBox = box => box && Number.isFinite(box.x) && Number.isFinite(box.y)
    && box.x >= 0 && box.y >= 0 && Number.isFinite(box.width)
    && Number.isFinite(box.height) && box.width > 0 && box.height > 0;
  try {
    const grid = frame.locator('.task-grid .task');
    const container = frame.locator('.challenge-container').first();
    if (await grid.count() !== 9) fail('capture_grid_count');
    if (!await container.isVisible()) fail('capture_grid_hidden');
    handles = await grid.elementHandles();
    if (handles.length !== 9) fail('capture_grid_handles');

    const boxes = [];
    for (const tile of handles) {
      if (!await tile.isVisible()) fail('capture_tile_hidden');
      const box = await tile.boundingBox();
      if (!validBox(box)) fail('capture_tile_box');
      boxes.push({ x: box.x, y: box.y, width: box.width, height: box.height });
    }

    const options = { type: 'png', scale: 'css', timeout: 10000 };
    const screenshot = async target => {
      screenshotPending = true;
      const image = await target.screenshot(options);
      screenshotPending = false;
      return image;
    };
    const image = await screenshot(container);
    const tiles = [];
    for (const tile of handles) tiles.push(await screenshot(tile));

    for (let index = 0; index < handles.length; index++) {
      const tile = handles[index];
      const box = await tile.boundingBox();
      if (!await tile.isVisible()) fail('capture_tile_hidden');
      if (!validBox(box)) fail('capture_tile_box');
      if (['x', 'y', 'width', 'height'].some(key => box[key] !== boxes[index][key])) fail('capture_tile_moved');
    }
    if (!await container.isVisible()) fail('capture_grid_hidden');
    const finalImage = await screenshot(container);
    if (!Buffer.isBuffer(image) || !Buffer.isBuffer(finalImage) || tiles.some(tile => !Buffer.isBuffer(tile))) fail('capture_other');
    if (!image.equals(finalImage)) fail('capture_grid_changed');
    if (!await grid.evaluateAll((nodes, originals) => nodes.length === 9
      && nodes.every((node, index) => node === originals[index] && node.isConnected), handles)) {
      fail('capture_grid_replaced');
    }
    return { image, tiles, boxes };
  } catch (error) {
    if (!failureCode) {
      const message = typeof error?.message === 'string' ? error.message : '';
      if (/target (?:page, context or browser|closed)|(?:page|context|browser) (?:has been |is |was )?closed/i.test(message)) failureCode = 'capture_browser_closed';
      else if (/frame (?:was |has been |is )?detached|detached frame|frame has been removed/i.test(message)) failureCode = 'capture_frame_detached';
      else if (screenshotPending && (error?.name === 'TimeoutError' || /\btimeout\b[\s\S]*\bexceeded\b/i.test(message))) failureCode = 'capture_screenshot_timeout';
      else if (/element (?:is |was |has been )?(?:not attached|detached)|not attached to the DOM/i.test(message)) failureCode = 'capture_grid_replaced';
      else failureCode = 'capture_other';
    }
    const sanitized = new Error('Não foi possível capturar uma grade estável de nove imagens');
    sanitized.code = failureCode;
    throw sanitized;
  } finally {
    await Promise.allSettled(handles.map(async handle => handle.dispose()));
  }
}
