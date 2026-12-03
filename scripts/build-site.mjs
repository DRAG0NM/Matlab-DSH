#!/usr/bin/env node
// 生成/校验 DSH 插件索引（site/index.json）。
//
//   node scripts/build-site.mjs           # 由 package.json + locale + git 生成索引与图标副本
//   node scripts/build-site.mjs --check   # 只校验：索引结构、版本/引擎一致、详情页与预览图合法
//
// 依据：docs/PUBLISHING.md（格式 1、source.git 需要 40 位 commit、图标相对索引 URL）。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SITE = join(ROOT, 'site')
const CHECK = process.argv.includes('--check')

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const pkg = readJson(join(ROOT, 'package.json'))
const en = readJson(join(ROOT, 'locale', 'en.json'))
const zh = readJson(join(ROOT, 'locale', 'zh.json'))

const fail = (message) => {
  console.error('FAIL:', message)
  process.exit(1)
}

// ---- 详情页 / 预览图约束（来自 DSH 插件打包规范）----
function validateDetailAssets() {
  for (const [localeName, locale] of [['en', en], ['zh', zh]]) {
    const detail = locale.meta?.detail
    if (detail) {
      const detailPath = join(ROOT, detail)
      if (!existsSync(detailPath)) fail(`locale/${localeName}.json 的 meta.detail 指向不存在的文件：${detail}`)
      const text = readFileSync(detailPath, 'utf8').trim()
      const imageLine = text.split(/\r?\n/).filter(Boolean)
      if (imageLine.length !== 1 || !/^!\[[^\]]*\]\([^)]+\)$/.test(imageLine[0])) {
        fail(`${detail} 必须恰好是一行图片引用（一个特性图）`)
      }
    }
  }
  const preview = join(ROOT, 'docs', 'preview.svg')
  if (!existsSync(preview)) fail('缺少 docs/preview.svg')
  const svg = readFileSync(preview, 'utf8')
  if (!/width="640"/.test(svg) || !/height="300"/.test(svg) || !/viewBox="0 0 640 300"/.test(svg)) {
    fail('docs/preview.svg 必须是 640×300、viewBox 0 0 640 300 的自包含 SVG')
  }
  for (const [label, pattern] of [
    ['<text', /<text[\s>]/i],
    ['<foreignObject', /<foreignObject[\s>]/i],
    ['<script', /<script[\s>]/i],
    ['动画', /<(animate|animateTransform|animateMotion|set)[\s>]/i],
    ['样式表', /<style[\s>]/i],
    ['远程资源', /(href|xlink:href)="https?:/i],
  ]) {
    if (pattern.test(svg)) fail(`docs/preview.svg 不允许出现${label}`)
  }
  const bytes = statSync(preview).size
  if (bytes > 1024 * 1024) fail(`docs/preview.svg 超过 1MiB：${bytes} 字节`)
  const icon = statSync(join(ROOT, 'icon.svg')).size
  if (icon > 32 * 1024) fail(`icon.svg 超过 32KiB：${icon} 字节`)
  return { previewBytes: bytes, iconBytes: icon }
}

// ---- 索引内容 ----
function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

function buildIndex() {
  let commit = ''
  let timestamp = Math.floor(Date.now() / 1000)
  try {
    commit = git(['rev-parse', 'HEAD'])
    timestamp = Number(git(['log', '-1', '--format=%ct']))
  } catch {
    fail('无法读取 git HEAD（site/index.json 的 source.git 需要 commit）')
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(`git commit 不是 40 位 SHA：${commit}`)

  const plugin = {
    name: pkg.name,
    title: en.meta.title && zh.meta.title ? { en: en.meta.title, zh: zh.meta.title } : { en: pkg.name },
    description:
      en.meta.description && zh.meta.description
        ? { en: en.meta.description, zh: zh.meta.description }
        : { en: pkg.description },
    icon: 'icons/dsh-matlab-online.svg',
    author: pkg.author,
    homepage: pkg.repository ? `${pkg.repository.url.replace(/\.git$/, '')}#readme` : undefined,
    repository: { url: pkg.repository?.url },
    versions: [
      {
        version: pkg.version,
        publishTimestamp: timestamp,
        source: { type: 'git', url: pkg.repository.url, commit },
        engines: { dsh: pkg.engines?.dsh },
      },
    ],
  }
  return {
    format: 1,
    title: { en: 'MATLAB execution for DSH', zh: 'MATLAB 执行能力' },
    metadata: {
      categories: ['automation', 'matlab'],
      labels: ['matlab', 'matlab-online', 'browser-automation', 'cdp'],
    },
    plugins: [plugin],
  }
}

const assets = validateDetailAssets()

if (CHECK) {
  const indexPath = join(SITE, 'index.json')
  if (!existsSync(indexPath)) fail('缺少 site/index.json（先运行 node scripts/build-site.mjs）')
  const index = readJson(indexPath)
  if (index.format !== 1) fail('site/index.json 的 format 必须是 1')
  const plugin = index.plugins?.find((item) => item.name === pkg.name)
  if (!plugin) fail(`site/index.json 里没有 ${pkg.name}`)
  const version = plugin.versions?.[0]
  if (version?.version !== pkg.version) {
    fail(`site/index.json 版本 ${version?.version} 与 package.json ${pkg.version} 不一致，请重新生成`)
  }
  if (version?.engines?.dsh !== pkg.engines?.dsh) fail('site/index.json 的 engines.dsh 与 package.json 不一致')
  if (!/^[0-9a-f]{40}$/.test(version?.source?.commit ?? '')) fail('site/index.json 的 source.commit 不是 40 位 SHA')
  if (!existsSync(join(SITE, plugin.icon))) fail(`site/index.json 引用的图标不存在：${plugin.icon}`)
  console.log(
    `site check OK：${pkg.name}@${pkg.version}，preview ${assets.previewBytes}B，icon ${assets.iconBytes}B`,
  )
} else {
  const index = buildIndex()
  mkdirSync(join(SITE, 'icons'), { recursive: true })
  copyFileSync(join(ROOT, 'icon.svg'), join(SITE, 'icons', 'dsh-matlab-online.svg'))
  writeFileSync(join(SITE, 'index.json'), JSON.stringify(index, null, 2) + '\n', 'utf8')
  console.log(`site/index.json 已生成：${pkg.name}@${pkg.version}（commit ${index.plugins[0].versions[0].source.commit.slice(0, 7)}）`)
}
