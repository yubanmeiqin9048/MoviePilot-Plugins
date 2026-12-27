import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import * as vue from 'vue'

const require = createRequire(import.meta.url)
const clientModule = { exports: {} }
vm.runInNewContext(ts.transpileModule(
  readFileSync(new URL('../src/api/client.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText, { exports: clientModule.exports, module: clientModule })
const client = clientModule.exports

// 执行 Config.vue 真实 setup，手动触发 onMounted 并用内存 api 替换宿主请求。
function compileConfigVue() {
  const { descriptor } = parse(readFileSync(new URL('../src/components/Config.vue', import.meta.url), 'utf8'))
  const script = compileScript(descriptor, { id: 'config-test' })
  const scriptCode = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const template = compileTemplate({ source: descriptor.template.content, filename: 'Config.vue', id: 'config-test' })
  const templateCode = ts.transpileModule(template.code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  return { scriptCode, templateCode }
}

function setupConfig({ initialConfig = {}, getImpl } = {}) {
  const { scriptCode: code } = compileConfigVue()
  const events = []
  const mountedCallbacks = []
  const calls = { get: [], put: [] }
  const api = {
    get: async path => {
      calls.get.push(path)
      return getImpl(path)
    },
    put: async (path, payload) => {
      calls.put.push({ path, payload })
      return { success: true, message: '已保存' }
    },
  }
  const props = vue.reactive({ api, initialConfig })
  const module = { exports: {} }
  vm.runInNewContext(code, {
    exports: module.exports,
    module,
    require: name => {
      if (name === 'vue') {
        return {
          ...vue,
          useId: () => 'test',
          inject: () => null,
          onMounted: fn => { mountedCallbacks.push(fn) },
        }
      }
      if (name === 'vuetify') return { useDisplay: () => ({ mdAndUp: vue.ref(true), smAndDown: vue.ref(false) }) }
      if (name === '@/api/client') return client
      if (name === '@/types/presentation') {
        return { sourceLabels: { moviepilot: 'MoviePilot 站点源', opensubtitles: 'OpenSubtitles', assrt: 'ASSRT' } }
      }
      if (name.startsWith('@/')) return {}
      return require(name)
    },
  })
  const scope = vue.effectScope()
  const state = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }))
  for (const callback of mountedCallbacks) callback()
  return { state, props, calls, events, stop: () => scope.stop() }
}

const plain = value => JSON.parse(JSON.stringify(value))
const settle = () => new Promise(resolve => setImmediate(resolve))

test('设置页从分类策略构建白名单选项并保留已保存但未列出的值', async () => {
  const component = setupConfig({
    initialConfig: {
      plugin_id: 'SubtitleAssistant',
      auto_category_whitelist: [' 动画/剧场版 ', '动画/剧场版', '', '旧分类'],
    },
    getImpl: async path => {
      assert.equal(path, 'media/classification/policy')
      return {
        categories: [
          { id: 'c1', media_type: '电影', name: '院线动画', path: ['动画', '剧场版'], enabled: true },
          { id: 'c2', media_type: '电视剧', name: '国产剧', path: ['国产剧'], enabled: true },
          { id: 'c3', media_type: '电影', name: '停用分类', path: ['停用'], enabled: false },
          { id: 'c4', media_type: '音乐', name: '华语', path: ['华语'], enabled: true },
          { id: 'c5', media_type: '电影', name: '未分类', path: ['未分类'], enabled: true },
        ],
      }
    },
  })
  try {
    await settle()
    const s = component.state
    assert.deepEqual(plain(s.autoCategoryWhitelist.value), ['动画/剧场版', '旧分类'])
    assert.deepEqual(plain(s.categoryOptions.value), [
      { title: '未分类', value: '未分类', group: '通用', subtitle: '未产出分类目录的媒体，以及策略默认的“未分类”兜底目录' },
      { title: '院线动画', value: '动画/剧场版', group: '电影分类', subtitle: '电影分类 · 目录路径：动画/剧场版' },
      { title: '国产剧', value: '国产剧', group: '电视剧分类', subtitle: '电视剧分类' },
    ])
    const items = plain(s.categorySelectItems.value)
    assert.ok(items.some(item => item.value === '旧分类' && item.group === '已保存但当前列表未列出'))
    assert.equal(s.groupSummary.value.categories, '仅选中的 2 个分类自动')
    assert.equal(s.groupErrors.value.categories, '')
    assert.ok(component.events.some(event => event[0] === 'layout'))
  } finally { component.stop() }
})

test('分类策略不可用时回退通用分类列表，且未分类只出现一次', async () => {
  const component = setupConfig({
    initialConfig: { plugin_id: 'SubtitleAssistant' },
    getImpl: async path => {
      if (path === 'media/classification/policy') throw new Error('forbidden')
      assert.equal(path, 'media/category')
      return { data: { 电影: ['未分类', '动画电影', '动画电影'], 电视剧: ['国产剧'], 音乐: ['华语'] } }
    },
  })
  try {
    await settle()
    const s = component.state
    assert.deepEqual(component.calls.get, ['media/classification/policy', 'media/category'])
    assert.equal(s.categoriesLoadError.value, '')
    assert.deepEqual(plain(s.categoryOptions.value.map(item => item.value)), ['未分类', '动画电影', '国产剧'])
  } finally { component.stop() }
})

test('两个分类接口都失败时给出重试提示且不影响已保存名单', async () => {
  const component = setupConfig({
    initialConfig: { plugin_id: 'SubtitleAssistant', auto_category_whitelist: ['动画电影'] },
    getImpl: async () => { throw new Error('network down') },
  })
  try {
    await settle()
    const s = component.state
    assert.ok(s.categoriesLoadError.value)
    assert.equal(s.categoriesLoading.value, false)
    assert.deepEqual(plain(s.autoCategoryWhitelist.value), ['动画电影'])
    assert.ok(s.categorySelectItems.value.some(item => item.value === '动画电影'))
  } finally { component.stop() }
})

test('白名单修改支持取消恢复、状态摘要更新并随普通配置保存', async () => {
  const component = setupConfig({
    initialConfig: { plugin_id: 'SubtitleAssistant', auto_category_whitelist: ['动画电影'] },
    getImpl: async path => {
      if (path === 'media/classification/policy') return { categories: [] }
      return {}
    },
  })
  try {
    await settle()
    const s = component.state
    assert.deepEqual(plain(s.nonSensitiveConfig().auto_category_whitelist), ['动画电影'])
    assert.equal(s.isDirty.value, false)

    s.autoCategoryWhitelist.value = ['国产剧', '未分类']
    assert.equal(s.isDirty.value, true)
    assert.equal(s.groupSummary.value.categories, '仅选中的 2 个分类自动')

    s.cancelConfigChanges()
    assert.equal(s.isDirty.value, false)
    assert.deepEqual(plain(s.autoCategoryWhitelist.value), ['动画电影'])

    s.autoCategoryWhitelist.value = []
    assert.equal(s.groupSummary.value.categories, '未限制，全部分类均可自动')
    await s.saveConfig()
    assert.equal(component.calls.put.length, 1)
    assert.equal(component.calls.put[0].path, 'plugin/SubtitleAssistant')
    assert.deepEqual(plain(component.calls.put[0].payload.auto_category_whitelist), [])
    assert.equal(s.isDirty.value, false)
  } finally { component.stop() }
})

test('VAutocomplete 下拉项按 Vuetify 插槽契约渲染标题、副标题并支持点击勾选', async () => {
  const { scriptCode, templateCode } = compileConfigVue()
  const runModule = (code, vueModule) => {
    const mod = { exports: {} }
    vm.runInNewContext(code, {
      exports: mod.exports,
      module: mod,
      require: name => {
        if (name === 'vue') return vueModule
        if (name === 'vuetify') return { useDisplay: () => ({ mdAndUp: vue.ref(true), smAndDown: vue.ref(false) }) }
        if (name === '@/api/client') return client
        if (name === '@/types/presentation') {
          return { sourceLabels: { moviepilot: 'MoviePilot 站点源', opensubtitles: 'OpenSubtitles', assrt: 'ASSRT' } }
        }
        return {}
      },
    })
    return mod.exports
  }
  const stubTypes = new Map()
  const stubFor = name => {
    if (!stubTypes.has(name)) stubTypes.set(name, { name: 'Stub' + String(name) })
    return stubTypes.get(name)
  }
  const scriptExports = runModule(scriptCode, {
    ...vue,
    useId: () => 'test',
    inject: () => null,
    onMounted: () => {},
  })
  const templateExports = runModule(templateCode, { ...vue, resolveComponent: stubFor, withDirectives: vnode => vnode })
  const api = {
    get: async path => {
      assert.equal(path, 'media/classification/policy')
      return {
        categories: [
          { id: 'c1', media_type: '电影', name: '动画', path: ['动画'], enabled: true },
          { id: 'c2', media_type: '电视剧', name: '动画', path: ['番剧'], enabled: true },
        ],
      }
    },
    put: async () => ({ success: true, message: '已保存' }),
  }
  const setupState = scriptExports.default.setup(
    vue.reactive({ api, initialConfig: { plugin_id: 'SubtitleAssistant' } }),
    { expose() {}, emit() {} },
  )
  await setupState.loadCategoryOptions()
  setupState.activeGroup.value = 'categories'
  setupState.expandedCard.value = 'categories'

  const tree = templateExports.render(vue.proxyRefs(setupState), [])
  const autocompletes = []
  const collect = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) collect(child)
      return
    }
    if (node.type && node.type.name === 'StubVAutocomplete') autocompletes.push(node)
    if (Array.isArray(node.children)) node.children.forEach(collect)
  }
  collect(tree)
  assert.ok(autocompletes.length > 0, '模板中应渲染媒体分类 VAutocomplete')

  const autocomplete = autocompletes[0]
  assert.equal(typeof autocomplete.children.item, 'function')
  const clicked = []
  for (const option of autocomplete.props.items) {
    // 按 Vuetify 3.7 VAutocomplete 的插槽参数结构传入（插槽属性名是 props，不是 itemProps）。
    const slotProps = {
      title: option.title,
      value: option.value,
      onClick: () => clicked.push(option.value),
    }
    const rendered = autocomplete.children.item({
      item: { title: option.title, value: option.value, props: slotProps, raw: option },
      index: 0,
      props: slotProps,
    })
    const items = (Array.isArray(rendered) ? rendered : [rendered]).filter(node => node && node.type && node.type.name === 'StubVListItem')
    assert.equal(items.length, 1, '分类 ' + option.value + ' 应渲染一个 VListItem')
    assert.equal(items[0].props.title, option.title)
    assert.equal(items[0].props.subtitle, option.subtitle)
    assert.equal(typeof items[0].props.onClick, 'function', 'VListItem 必须透传 Vuetify 的 onClick 以支持勾选')
    items[0].props.onClick()
  }
  assert.deepEqual(plain(clicked), plain(autocomplete.props.items.map(item => item.value)))
})
