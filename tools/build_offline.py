#!/usr/bin/env python3
"""Build the standalone game with Python 3's standard library. Run from any directory."""

import base64
import gzip
import json
import posixpath
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT.parent / 'KEXIN.html'
MIME = {
    '.glb': 'model/gltf-binary', '.webp': 'image/webp', '.png': 'image/png',
    '.woff2': 'font/woff2', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.css': 'text/css',
    '.json': 'application/json', '.js': 'text/javascript',
}
IMPORT = re.compile(r"""(\b(?:from\s+|import\s*(?:\(\s*)?))(['"`])((?:\.{1,2}/|three\b)[^'"`\s]*)\2""")
UI_PATH = re.compile(r"""(['"])(?:\./)?(assets/(?:ui|fonts)/[\w.-]+)\1""")


def rewrite_module(path, source, paths, pending):
    """Blob URLs have no parent directory. Map module specifiers to file names."""
    def module_ref(match):
        prefix, quote, spec = match.groups()
        if spec == 'three':
            target = 'vendor/three/three.module.js'
        elif spec.startswith('three/'):
            target = 'vendor/' + spec
        else:
            target = posixpath.normpath(posixpath.join(posixpath.dirname(path), spec))
        if '${' not in target and target not in paths:
            raise ValueError(f'{path} references a missing module: {target}')
        if target in paths:
            pending.add(target)
        return prefix + quote + '@kx/' + target + quote

    source = IMPORT.sub(module_ref, source)
    if path.startswith(('runtime/', 'src/')):
        source = re.sub(r'\bnew URL\(', 'globalThis.__kxURL(', source)
    if path == 'runtime/internal/asset-core.js':
        pending.update(re.findall(r'"(runtime/[a-z-]+\.js)"', source))
        # A Blob already has a unique URL. Adding a cache-busting query invalidates it.
        source = source.replace('url.searchParams.set("sha256", sha256);',
                                'if(url.protocol!=="blob:")url.searchParams.set("sha256",sha256);')
    if path == 'src/ui/game_ui.assets.js':
        source = UI_PATH.sub(lambda m: f'globalThis.__kxURL("{m[2]}").href', source)
    return source


def pack():
    paths = {'asset-manifest.json', 'audio-manifest.json'}
    for folder in ('src', 'runtime', 'vendor', 'locales', 'assets/fonts', 'assets/audio',
                   'assets/ui', 'assets/generated', 'assets/textures', 'assets/procedural'):
        for f in (ROOT / folder).rglob('*'):
            if f.is_file() and f.suffix in MIME and not f.name.startswith('.'):
                paths.add(f.relative_to(ROOT).as_posix())
    # Include static imports recursively, and modules selected at runtime by manifest or name.
    pending = {p for p in paths if not p.endswith('.js') or
               p.startswith(('src/effects/', 'src/assets/', 'assets/procedural/'))}
    pending.add('src/main.js')
    included = set()
    payload, index = bytearray(), []
    while pending:
        path = min(pending)
        pending.remove(path)
        if path in included:
            continue
        included.add(path)
        file = ROOT / path
        raw = file.read_bytes()
        if file.suffix == '.js':
            raw = rewrite_module(path, raw.decode('utf-8'), paths, pending).encode('utf-8')
        index.append((path, MIME[file.suffix], len(raw)))
        payload.extend(raw)
    packed = gzip.compress(payload, compresslevel=6, mtime=0)
    return json.dumps(index, separators=(',', ':')), base64.b64encode(packed).decode('ascii')


BOOT = r"""
<script type="application/octet-stream" id="kx-pack">@PACK@</script>
<script>
(async function startOffline() {
  if (!globalThis.DecompressionStream || !HTMLScriptElement.supports?.('importmap')) {
    throw Error('请使用新版 Chrome、Edge、Firefox 或 Safari 16.4 以上版本。');
  }
  const files=new Map(), names=new Map(), imports=Object.create(null);
  function register(path, type, bytes) {
    const url=URL.createObjectURL(new Blob([bytes], {type}));
    files.set(path, url);
    names.set(url, path);
    if(type==='text/javascript') imports['@kx/'+path]=url;
  }
  // Resolve game-relative URLs without patching fetch, the URL constructor or Three.js.
  globalThis.__kxURL=(input,base='file:///')=>{
    const parent=names.get(String(base));
    const logical=new URL(input,parent?'file:///'+parent:base);
    if(logical.protocol!=='file:'||logical.pathname.endsWith('/')) return logical;
    const key=decodeURIComponent(logical.pathname.slice(1));
    if(!files.has(key)) throw Error('离线包缺少资源 '+key);
    return new URL(files.get(key));
  };
  async function unpack() {
    const tag=document.getElementById('kx-pack');
    const encoded=tag.textContent;
    tag.remove();
    let data;
    if(Uint8Array.fromBase64) data=Uint8Array.fromBase64(encoded);
    else {
      const raw=atob(encoded);
      data=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++) data[i]=raw.charCodeAt(i);
    }
    const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
    const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
    let offset=0;
    const sheets=[];
    for(const [path,type,size] of @INDEX@) {
      const part=bytes.subarray(offset,offset+size);
      if(type==='text/css') sheets.push([path,new TextDecoder().decode(part)]);
      else register(path,type,part);
      offset+=size;
    }
    if(offset!==bytes.length) throw Error('游戏文件不完整，请重新下载。');
    for(const [path,css] of sheets) {
      const resolved=css.replace(/url\(\s*(['"]?)(\.\.?\/[^'")]+)\1\s*\)/g,(_,q,rel)=>
        'url("'+globalThis.__kxURL(rel,'file:///'+path).href+'")');
      register(path,'text/css',resolved);
    }
  }
  await unpack();
  const map=document.createElement('script');
  map.type='importmap';
  map.textContent=JSON.stringify({imports});
  document.head.appendChild(map);
  @FONTS@
  const style=document.createElement('link');
  style.rel='stylesheet';
  style.href=files.get('src/ui/game_ui.css');
  await new Promise((resolve,reject)=>{
    style.onload=resolve;
    style.onerror=()=>reject(Error('无法加载游戏样式。'));
    document.head.appendChild(style);
  });
  await import('@kx/src/main.js');
})().catch(error=>{
  console.error(error);
  window.showWorkshopError('工坊启动失败。'+(error.message||error));
});
</script>
"""


def build():
    html = (ROOT / 'index.html').read_text(encoding='utf-8')
    # File-based pages have no HTTP encoding header. Keep charset within the first 1 KiB.
    html = re.sub(r'<meta charset="utf-8"\s*/?>', '', html)
    html = html.replace('<head>', '<head>\n  <meta charset="utf-8">', 1)
    html = re.sub(r"""<script\b[^>]*\bid=['"]local-help['"][^>]*>.*?</script>""", '', html, flags=re.S)
    html = re.sub(r'<script type="importmap">.*?</script>', '', html, flags=re.S)
    html = re.sub(r' *<link rel="(?:preload|modulepreload|stylesheet)"[^>]*>\s*', '', html)
    html = re.sub(r'<noscript data-hm-ui-font-boot>.*?</noscript>', '', html, flags=re.S)
    font_tag = re.search(r'<script data-hm-ui-font-boot>(.*?)</script>', html, flags=re.S)
    fonts = font_tag[1].replace('"./"+f[i]', 'files.get(f[i])').replace('"./"+e.css', 'files.get(e.css)')
    fonts = fonts.replace('"./\'+c.num+\'"', '"\'+files.get(c.num)+\'"')
    html = html.replace(font_tag[0], '')
    entry = '<script type="module" src="./src/main.js"></script>'
    if html.count(entry) != 1:
        raise ValueError('Cannot locate the game entry in index.html')
    index, encoded = pack()
    script = BOOT.replace('@FONTS@', fonts).replace('@INDEX@', index).replace('@PACK@', encoded)
    notices = "\n".join(f.read_text() for f in sorted((ROOT / "licenses").glob("*.txt")))
    html += "\n<!-- Third-party notices\n" + notices.replace("--", "—") + "\n-->\n"
    OUTPUT.write_text(html.replace(entry, script), encoding='utf-8')
    print(f'{OUTPUT} ({OUTPUT.stat().st_size / 1048576:.2f} MiB)')


if __name__ == '__main__':
    build()
