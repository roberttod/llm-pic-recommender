import http from 'http';
const PORT = 8099;
const RED_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PAGE = `<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1"><title>NAVTEST</title></head>
<body style="margin:0;background:#102030;color:#fff;font:16px -apple-system">
<h2 style="padding:12px">navtest page (real navigation)</h2>
<div style="padding:12px">remote image:</div>
<img id=remote referrerpolicy=no-referrer style="width:220px;display:block;margin:0 12px" src="https://upload.wikimedia.org/wikipedia/commons/thumb/e/e7/Everest_North_Face_toward_Base_Camp_Tibet_Luca_Galuzzi_2006.jpg/330px-Everest_North_Face_toward_Base_Camp_Tibet_Luca_Galuzzi_2006.jpg">
<div style="padding:12px">data-uri image (red bar):</div>
<img id=datauri style="width:220px;height:40px;display:block;margin:0 12px" src="${RED_PNG}">
</body></html>`;
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(PAGE);
}).listen(PORT, () => console.log('serving on', PORT));
