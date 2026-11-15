'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { loadLocalConfig, LocalConfigError } = require('./local-config');
const { readRepositoryImages, readRepositoryImage } = require('./repository-images');
const { createRecordStore } = require('./record-store');

let localConfig;
try {
  localConfig = loadLocalConfig();
} catch (error) {
  if (!(error instanceof LocalConfigError)) {
    throw error;
  }
  console.error(error.message);
  process.exit(1);
}
for (const warning of localConfig.warnings) {
  console.warn(`설정 경고: ${warning}`);
}

const repositoryImages = readRepositoryImages();
if (repositoryImages.available) {
  console.log(`사진 저장소: 사진 ${repositoryImages.count}장을 읽었습니다.`);
} else {
  console.warn(`[RepositoryImages] 사진 저장소를 읽지 못했습니다: ${repositoryImages.reason}`);
}

const recordStore = createRecordStore();

const PUBLIC_ROOT = path.resolve(__dirname, '../public');
const STANDARDS_PATH = path.resolve(__dirname, '../materials/standards.json');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8'
};

const server = http.createServer((request, response) => {
  let requestUrl;
  let pathname;
  try {
    requestUrl = new URL(request.url, 'http://127.0.0.1:8765');
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    response.writeHead(400, { 'Cache-Control': 'no-store' });
    response.end('Bad Request');
    return;
  }

  if (pathname.startsWith('/api/')) {
    const sendJson = (data, statusCode = 200) => {
      response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(JSON.stringify(data));
    };

    if (pathname === '/api/health' && request.method === 'GET') {
      sendJson({ status: 'ok' });
      return;
    }

    if (pathname === '/api/records' && request.method === 'GET') {
      sendJson(recordStore.list());
      return;
    }

    if (pathname === '/api/standards' && request.method === 'GET') {
      try {
        const standards = fs.existsSync(STANDARDS_PATH)
          ? JSON.parse(fs.readFileSync(STANDARDS_PATH, 'utf8'))
          : { standards: [] };
        sendJson(standards);
      } catch (error) {
        sendJson({ error: error.message }, 500);
      }
      return;
    }

    if (pathname === '/api/repository-images' && request.method === 'GET') {
      if (!repositoryImages.available) {
        sendJson({
          success: false,
          available: false,
          error: '사진 저장소를 연결하지 못했습니다. 저장소 경로와 사진 파일을 확인해 주세요.',
          total: 0,
          images: []
        }, 503);
        return;
      }

      const track = requestUrl.searchParams.get('track');
      const filteredImages = repositoryImages.images
        .filter((image) => !['quality', 'safety'].includes(track) || image.track === track)
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((image) => ({
          id: image.id,
          track: image.track,
          url: `/api/repository-images/${encodeURIComponent(image.id)}/file`
        }));
      sendJson({ success: true, available: true, total: filteredImages.length, images: filteredImages });
      return;
    }

    const repositoryImageMatch = pathname.match(/^\/api\/repository-images\/([^/]+)\/file$/);
    if (repositoryImageMatch && request.method === 'GET') {
      const imageId = repositoryImageMatch[1];
      const image = readRepositoryImage(imageId);
      if (!image) {
        sendJson({ error: '사진을 찾지 못했습니다.' }, 404);
        return;
      }

      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': image.length,
        'Cache-Control': 'private, max-age=3600'
      });
      response.end(image);
      return;
    }

    sendJson({ error: '없는 데이터 주소입니다.' }, 404);
    return;
  }

  const relativePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_ROOT, `.${relativePath}`);
  if (filePath !== PUBLIC_ROOT && !filePath.startsWith(`${PUBLIC_ROOT}${path.sep}`)) {
    response.writeHead(404, { 'Cache-Control': 'no-store' });
    response.end('Not found');
    return;
  }

  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }

    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath).pipe(response);
  });
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error('8765번 포트를 이미 쓰고 있습니다. 먼저 켠 서버 창에서 Ctrl+C로 끈 뒤 다시 켜세요.');
    process.exitCode = 1;
    return;
  }
  console.error(error.message);
  process.exitCode = 1;
});

server.listen(8765, '127.0.0.1', () => {
  console.log('현장 리스크 대시보드: http://127.0.0.1:8765');
});