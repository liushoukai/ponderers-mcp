#!/usr/bin/env node

'use strict';

const https = require('https');
const http = require('http');
const tls = require('tls');
const { URL } = require('url');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { promisify } = require('util');
const { pipeline } = require('stream');

const streamPipeline = promisify(pipeline);

const MAX_RETRIES = 3;
const DOWNLOAD_TIMEOUT = 180000;
const RETRY_DELAY = 2000;

const GITHUB_USER = 'liushoukai';
const GITHUB_REPO = 'ponderers-mcp';

function buildDownloadUrl(version, binName) {
  return `https://github.com/${GITHUB_USER}/${GITHUB_REPO}/releases/download/v${version}/${binName}`;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Resolve proxy URL for the given target protocol.
function getProxyUrl(protocol) {
  if (protocol === 'https:') {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.HTTP_PROXY || process.env.http_proxy || '';
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || '';
}

// Open a TLS socket through an HTTP CONNECT proxy tunnel.
function openHttpsProxyTunnel(proxyUrl, targetUrl) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const targetPort = targetUrl.port || 443;
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const headers = { Host: authority };

    if (proxy.username || proxy.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      ).toString('base64');
      headers['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const proxyClient = proxy.protocol === 'https:' ? https : http;
    const req = proxyClient.request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: DOWNLOAD_TIMEOUT,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
      });
      resolve(tlsSocket);
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Proxy connection timed out'));
    });
    req.end();
  });
}

// Ad-hoc sign downloaded macOS binaries so Apple Silicon does not SIGKILL them.
function signMacBinary(dest) {
  if (process.platform !== 'darwin') {
    return;
  }
  try {
    execFileSync('codesign', ['--force', '--sign', '-', dest], { stdio: 'ignore' });
  } catch (_) {
    // Ignore if codesign is unavailable.
  }
}

async function download(url, dest, remainingRedirects = 10) {
  if (remainingRedirects <= 0) {
    throw new Error('Too many redirects');
  }

  const parsedUrl = new URL(url);
  const proxyUrl = getProxyUrl(parsedUrl.protocol);
  const options = {
    headers: { 'User-Agent': 'ponderers-mcp-installer' },
    timeout: DOWNLOAD_TIMEOUT,
  };

  let request;
  if (proxyUrl && parsedUrl.protocol === 'https:') {
    const tlsSocket = await openHttpsProxyTunnel(proxyUrl, parsedUrl);
    options.createConnection = () => tlsSocket;
    options.agent = false;
    request = https.get(url, options);
  } else if (proxyUrl && parsedUrl.protocol === 'http:') {
    const proxy = new URL(proxyUrl);
    request = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      path: url,
      headers: { ...options.headers, Host: parsedUrl.host },
      timeout: DOWNLOAD_TIMEOUT,
    });
    request.end();
  } else {
    const protocol = parsedUrl.protocol === 'https:' ? https : http;
    request = protocol.get(url, options);
  }

  return new Promise((resolve, reject) => {
    request.on('response', (response) => {
      const { statusCode } = response;

      if (statusCode === 301 || statusCode === 302 || statusCode === 307 || statusCode === 308) {
        response.resume();
        download(response.headers.location, dest, remainingRedirects - 1)
          .then(resolve).catch(reject);
        return;
      }

      if (statusCode !== 200) {
        response.resume();
        reject(new Error(`Download failed: HTTP ${statusCode}`));
        return;
      }

      const file = fs.createWriteStream(dest);
      const totalSize = parseInt(response.headers['content-length'], 10);
      let downloaded = 0;
      let lastPercent = 0;

      response.setTimeout(DOWNLOAD_TIMEOUT, () => {
        request.destroy();
        reject(new Error('Download timed out'));
      });

      response.on('data', (chunk) => {
        downloaded += chunk.length;
        if (!totalSize) {
          return;
        }
        const percent = Math.floor((downloaded / totalSize) * 100);
        if (percent >= lastPercent + 10) {
          process.stderr.write(`\rProgress: ${percent}%`);
          lastPercent = percent;
        }
      });

      streamPipeline(response, file)
        .then(() => {
          process.stderr.write('\rProgress: 100%\n');
          if (process.platform !== 'win32') {
            fs.chmodSync(dest, '755');
          }
          signMacBinary(dest);
          resolve();
        })
        .catch(reject);
    });

    request.on('error', reject);
    request.on('timeout', () => {
      request.destroy();
      reject(new Error('Request timed out'));
    });
  });
}

async function downloadWithRetry(url, dest) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 1) {
        process.stderr.write(`\nAttempt ${attempt}/${MAX_RETRIES}...\n`);
        await delay(RETRY_DELAY);
      }
      await download(url, dest);
      return;
    } catch (err) {
      process.stderr.write(`\nAttempt ${attempt}/${MAX_RETRIES} failed: ${err.message}\n`);
      if (fs.existsSync(dest)) {
        try { fs.unlinkSync(dest); } catch (_) {}
      }
      if (attempt === MAX_RETRIES) {
        throw err;
      }
    }
  }
}

// Download the platform binary for the given version to dest.
async function downloadBinary(version, binName, dest) {
  const url = buildDownloadUrl(version, binName);
  process.stderr.write(`Downloading binary: ${binName}\n`);
  process.stderr.write(`Version: v${version}\n`);
  process.stderr.write(`URL: ${url}\n`);
  await downloadWithRetry(url, dest);
}

module.exports = { downloadBinary, buildDownloadUrl };
