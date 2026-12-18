"""UI V3 merge regressions against a real, disposable server; no screenshots."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def serve(data: Path) -> None:
    from app import paths
    paths.DATA_ROOT = data
    from server import build_server
    httpd, _, _ = build_server(auto_open_browser=False)
    try:
        httpd.serve_forever(poll_interval=0.1)
    finally:
        httpd.server_close()


class UiV3IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import socket
        from playwright.sync_api import sync_playwright
        from tools.ui_smoke import find_browser

        scratch = ROOT / '.scratch/verify'
        scratch.mkdir(parents=True, exist_ok=True)
        cls.temp = tempfile.TemporaryDirectory(prefix='ui-v3-', dir=scratch)
        cls.data = Path(cls.temp.name)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        config_dir = cls.data / 'config'
        config_dir.mkdir()
        (config_dir / 'app.json').write_text(json.dumps({
            'workspace': 'Workspace', 'port': port, 'auto_open_browser': False,
            'workspace_migration': {'enabled': False}, 'llm': {'enabled': False},
        }), encoding='utf-8')
        cls.url = f'http://127.0.0.1:{port}'
        cls.log = (cls.data / 'server.log').open('w', encoding='utf-8')
        cls.process = subprocess.Popen([sys.executable, '-u', str(Path(__file__).resolve()),
                                       '--serve-data', str(cls.data)], cwd=ROOT,
                                      stdout=cls.log, stderr=subprocess.STDOUT,
                                      env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
        cls.addClassCleanup(cls.close_server)
        for _ in range(100):
            try:
                with urlopen(cls.url + '/api/health', timeout=0.3):
                    break
            except OSError:
                if cls.process.poll() is not None:
                    raise RuntimeError((cls.data / 'server.log').read_text(encoding='utf-8'))
                time.sleep(0.1)
        else:
            raise RuntimeError('Disposable server did not become ready')
        cls.pw = sync_playwright().start()
        cls.addClassCleanup(cls.pw.stop)
        cls.browser = cls.pw.chromium.launch(headless=True, executable_path=find_browser())
        cls.addClassCleanup(cls.browser.close)

    @classmethod
    def close_server(cls):
        cls.process.terminate()
        cls.process.wait(timeout=10)
        cls.log.close()
        import shutil
        logs = ROOT / '.scratch/logs'
        logs.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cls.data / 'server.log', logs / 'ui-v3-integration.log')
        cls.temp.cleanup()

    def setUp(self):
        self.page = self.browser.new_page(viewport={'width': 1280, 'height': 800})
        self.addCleanup(self.page.close)

    def docs(self):
        with urlopen(self.url + '/api/docs?kind=note') as response:
            return json.load(response)

    def choose(self, choice):
        self.page.locator(f'[data-dialog-result="{choice}"]').click()
        self.page.locator('#workbench-dialog').wait_for(state='detached')

    def test_concurrent_billing_initialization(self):
        from concurrent.futures import ThreadPoolExecutor
        import threading
        barrier = threading.Barrier(8)
        def read(index):
            barrier.wait(timeout=5)
            endpoint = 'prices' if index % 2 else 'summary'
            with urlopen(self.url + '/api/plugins/billing/' + endpoint, timeout=10) as response:
                return json.load(response)
        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertEqual(len(list(pool.map(read, range(8)))), 8)

    def test_daily_plan_startup_reminder_respects_dismissal_and_saved_plans(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect

        page = self.page
        page.add_init_script("localStorage.setItem('journalReminder', '0')")
        editor = page.locator('#dp-text')
        for offset, selector in enumerate(('#modal-close', '#dp-later', '#modal-backdrop'), start=1):
            with self.subTest(close_control=selector):
                page.clock.set_fixed_time(datetime(2032, 5, offset, 10, tzinfo=timezone.utc))
                page.goto(self.url + '/', wait_until='networkidle')
                expect(editor).to_be_visible()
                if selector == '#modal-backdrop':
                    page.locator(selector).click(position={'x': 10, 'y': 10})
                else:
                    page.locator(selector).click()
                expect(editor).to_be_hidden()
                page.reload(wait_until='networkidle')
                expect(editor).to_be_hidden()

        saved_day = datetime(2032, 5, 4, 10, tzinfo=timezone.utc)
        page.clock.set_fixed_time(saved_day)
        page.reload(wait_until='networkidle')
        expect(editor).to_be_visible()
        editor.fill('确认当天安排')
        page.locator('#dp-save').click()
        expect(editor).to_be_hidden()
        page.reload(wait_until='networkidle')
        expect(editor).to_be_hidden()

        fresh_page = self.browser.new_page()
        self.addCleanup(fresh_page.close)
        fresh_page.clock.set_fixed_time(saved_day)
        fresh_page.add_init_script("localStorage.setItem('journalReminder', '0')")
        fresh_page.goto(self.url + '/', wait_until='networkidle')
        expect(fresh_page.locator('#dp-text')).to_be_hidden()
        expect(fresh_page.locator('#daily-plan-widget')).to_contain_text('确认当天安排')
        fresh_page.locator('[data-daily-plan]').click()
        expect(fresh_page.locator('#dp-text')).to_have_value('确认当天安排')

    def test_daily_plan_checklist_persists_and_recovers_from_save_error(self):
        from datetime import date
        from playwright.sync_api import expect

        page = self.page
        endpoint = self.url + '/api/daily-plan'
        today = date.today().isoformat()
        lines = ['1. 重复任务', '', '2. 重复任务', '- [X] 已完成']
        lines.extend(f'任务 {number}' for number in range(4, 11))
        initial = '\n'.join(lines)
        self.assertTrue(page.request.post(endpoint, data={'date': today, 'content': initial}).ok)
        page.add_init_script("localStorage.setItem('journalReminder', '0')")
        page.goto(self.url + '/', wait_until='networkidle')
        if page.locator('#dp-later').is_visible():
            page.locator('#dp-later').click()

        widget = page.locator('#daily-plan-widget')
        tasks = widget.get_by_role('checkbox')
        expect(tasks).to_have_count(10)
        duplicates = widget.get_by_role('checkbox', name='重复任务', exact=True)
        expect(duplicates.first).not_to_be_checked()
        expect(widget.get_by_role('checkbox', name='已完成', exact=True)).to_be_checked()

        with page.expect_response(lambda response: response.url == endpoint and response.request.method == 'POST') as saved:
            duplicates.nth(1).check()
        self.assertTrue(saved.value.ok)
        updated = page.request.get(endpoint, params={'date': today}).json()['content'].split('\n')
        self.assertEqual(updated[:2], lines[:2])
        self.assertIn('[x]', updated[2])
        self.assertEqual(updated[3:], lines[3:])

        last = widget.get_by_role('checkbox', name='任务 10', exact=True)
        expect(last).to_be_enabled()
        with page.expect_response(lambda response: response.url == endpoint and response.request.method == 'POST') as saved:
            last.check()
        self.assertTrue(saved.value.ok)
        page.reload(wait_until='networkidle')
        if page.locator('#dp-later').is_visible():
            page.locator('#dp-later').click()
        expect(duplicates.first).not_to_be_checked()
        expect(duplicates.nth(1)).to_be_checked()
        expect(last).to_be_checked()

        page.route(endpoint, lambda route: route.fulfill(status=500, json={'message': '模拟保存失败'}))
        last.click()
        expect(widget.get_by_role('alert')).to_be_visible()
        expect(last).to_be_checked()
        page.unroute(endpoint)
        with page.expect_response(lambda response: response.url == endpoint and response.request.method == 'POST') as saved:
            last.uncheck()
        self.assertTrue(saved.value.ok)
        expect(last).not_to_be_checked()

        widget.get_by_role('button', name='编辑今日计划').click()
        editor = widget.get_by_role('textbox', name='编辑今日计划')
        editor.fill(editor.input_value() + '\n新增任务')
        widget.get_by_role('button', name='保存', exact=True).click()
        expect(duplicates.nth(1)).to_be_checked()
        added = widget.get_by_role('checkbox', name='新增任务', exact=True)
        expect(added).not_to_be_checked()
        with page.expect_response(lambda response: response.url == endpoint and response.request.method == 'POST') as saved:
            added.press('Space')
        self.assertTrue(saved.value.ok)
        expect(added).to_be_checked()

    def test_draft_guards_failed_save_and_inflight_edits(self):
        p = self.page
        p.goto(self.url + '/#notes', wait_until='networkidle')
        p.locator('#new-doc').click()
        p.locator('[data-doc-draft]').wait_for()
        self.assertEqual(self.docs(), [])
        p.locator('#doc-save').click()
        self.assertEqual(self.docs(), [])
        p.locator('#f-title').fill('知识-方法-合并验收')
        p.locator('#md-input').fill('# 合并验收\n\n第一版')
        p.locator('[data-route="projects"]').click()
        self.choose('cancel')
        self.assertTrue(p.locator('#md-input').is_visible())
        self.assertEqual(self.docs(), [])
        p.locator('[data-route="projects"]').click()
        self.choose('save')
        p.wait_for_function("location.hash === '#projects'")
        self.assertEqual(len(self.docs()), 1)

        if not p.locator('[data-route="notes"]').is_visible():
            p.locator('[data-group-toggle="research"]').click()
        p.locator('[data-route="notes"]').click()
        p.locator('#md-input').wait_for()
        p.locator('#md-input').fill('保留未保存内容')
        p.route('**/api/docs/*', lambda route: route.fulfill(
            status=500, content_type='application/json', body='{"error":"injected failure"}')
            if route.request.method == 'POST' else route.continue_())
        p.locator('[data-route="projects"]').click()
        self.choose('save')
        p.wait_for_function("!document.querySelector('#doc-save').disabled")
        self.assertEqual(p.locator('#md-input').input_value(), '保留未保存内容')
        self.assertEqual(p.evaluate('location.hash'), '#notes')
        p.unroute('**/api/docs/*')

        p.locator('#md-input').fill('请求发出时的内容')
        held = []
        def delay(route):
            if route.request.method == 'POST':
                held.append(route)
            else:
                route.continue_()
        p.route('**/api/docs/*', delay)
        p.locator('#doc-save').click()
        p.wait_for_timeout(100)
        self.assertEqual(len(held), 1)
        p.locator('#md-input').fill('请求期间继续输入的内容')
        held[0].continue_()
        p.wait_for_function("!document.querySelector('#doc-save').disabled")
        self.assertEqual(p.locator('#md-input').input_value(), '请求期间继续输入的内容')
        self.assertTrue(p.evaluate('ERWDesktop.hasUnsavedChanges()'))
        p.unroute('**/api/docs/*')
        p.locator('[data-route="projects"]').click()
        self.choose('discard')
        p.wait_for_function("location.hash === '#projects'")
        self.assertEqual(len(self.docs()), 1)

    def test_floating_reader_previews_headings_before_jumping(self):
        from playwright.sync_api import expect

        page = self.page
        page.add_init_script("""Object.defineProperty(window, 'documentPictureInPicture', {value: undefined});
            localStorage.setItem('journalReminder', '0');""")
        page.goto(self.url + '/#notes', wait_until='networkidle')
        if page.locator('#dp-later').is_visible():
            page.locator('#dp-later').click()
        page.locator('#new-doc').click()
        field = page.locator('#md-input')
        source = (
            '# 甲章\n\n' + '正文开头。\n\n' * 25
            + '## 同名小节\n\n第一小节内容。\n\n'
            + '# 乙章\n\n## 同名小节\n\n第二小节内容。\n\n'
            + '| 名称 | 数值 |\n| --- | --- |\n| 示例 | 42 |\n\n'
            + '### 细节\n\n小节中的细节。\n\n'
            + '## 乙章结尾\n\n' + '更多正文。\n\n' * 25
        )
        field.fill(source)
        expect(page.locator('#md-preview h2').first).to_have_text('同名小节')
        with page.expect_popup() as popup:
            page.locator('#md-float').click()
        reader = popup.value
        self.addCleanup(reader.close)
        reader.set_viewport_size({'width': 560, 'height': 620})
        content = reader.locator('#reader-content')
        outline = reader.locator('#reader-outline')
        toggle = reader.get_by_role('button', name='目录', exact=True)
        preview = reader.locator('.reader-outline-excerpt')
        initial_scroll = content.evaluate('(element) => element.scrollTop')
        expect(outline).to_be_hidden()
        toggle.click()
        chapter_buttons = outline.get_by_role('button', name='同名小节', exact=True)
        chapter_buttons.nth(1).click()
        expect(chapter_buttons.nth(1)).to_have_attribute('aria-current', 'true')
        self.assertEqual(chapter_buttons.nth(1).evaluate("node => getComputedStyle(node).paddingInlineStart"), '17px')
        expect(preview).to_contain_text('第二小节内容。')
        expect(preview).to_contain_text('小节中的细节。')
        expect(preview.locator('td').last).to_have_text('42')
        expect(preview).not_to_contain_text('乙章结尾')
        expect(preview).not_to_contain_text('第一小节内容。')
        self.assertEqual(content.evaluate('(element) => element.scrollTop'), initial_scroll)
        reader.keyboard.press('Escape')
        expect(outline).to_be_hidden()
        self.assertEqual(content.evaluate('(element) => element.scrollTop'), initial_scroll)

        reader.set_viewport_size({'width': 350, 'height': 460})
        toggle.click()
        chapter_buttons.nth(1).click()
        field.fill(source.replace('第二小节内容。', '第二小节有更新。'))
        expect(preview).to_contain_text('第二小节有更新。')
        expect(chapter_buttons.nth(1)).to_have_attribute('aria-current', 'true')
        self.assertLess(outline.locator('nav').bounding_box()['y'], preview.bounding_box()['y'])
        self.assertTrue(reader.evaluate('document.documentElement.scrollWidth === innerWidth'))
        outline.get_by_role('button', name='跳转到此处').click()
        expect(outline).to_be_hidden()
        target = content.get_by_role('heading', name='同名小节', exact=True).nth(1)
        expect(target).to_be_focused()
        self.assertAlmostEqual(target.bounding_box()['y'] - content.bounding_box()['y'], 12, delta=2)

        field.fill('没有标题的正文。')
        expect(toggle).to_be_disabled()
        expect(content).to_have_text('没有标题的正文。')

    def test_native_bridge_chrome_theme_and_exit_guard(self):
        p = self.page
        p.add_init_script("""window.__nativeCalls=[];
          const state={title:'Test Workbench',maximized:false,hidden:false,close_action:'hide',tray_available:true};
          window.pywebview={api:{
            desktop_get_state:async()=>state,
            desktop_set_theme:async theme=>{window.__nativeCalls.push(['theme',theme]);return state},
            desktop_resolve_exit:async(...args)=>window.__nativeCalls.push(['exit',...args]),
            desktop_focus_state:async()=>({running:false,remaining:1500,total:1500,mode:'focus'})
          }};""")
        p.goto(self.url + '/#notes', wait_until='networkidle')
        p.wait_for_function("document.documentElement.dataset.desktop === 'true'")
        self.assertEqual(p.locator('#desktop-titlebar').count(), 1)
        self.assertEqual(p.locator('#desktop-titlebar #page-title').count(), 1)
        p.evaluate("document.documentElement.dataset.theme='dark'")
        p.wait_for_function("window.__nativeCalls.some(c=>c[0]==='theme'&&c[1]==='dark')")
        p.locator('#new-doc').click()
        p.locator('#md-input').fill('退出前需要确认的草稿')
        p.evaluate("void ERWDesktop.requestExit('test-token')")
        self.choose('cancel')
        p.wait_for_function("window.__nativeCalls.some(c=>c[0]==='exit'&&c[1]==='test-token'&&c[2]===false)")
        self.assertTrue(p.evaluate('ERWDesktop.hasUnsavedChanges()'))

    def test_routes_and_lazy_libraries(self):
        result = subprocess.run([sys.executable, str(ROOT / 'tools/ui_smoke.py'),
                                 '--base-url', self.url, '--strict', '--json'],
                                cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        print(json.dumps({'routes_checked': report['routes_checked'],
                          'console_errors': report['console_errors'],
                          'failed_requests': report['failed_requests'],
                          'heavy_libs_on_first_screen': report['heavy_libs_on_first_screen']}, ensure_ascii=False))


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--serve-data':
        serve(Path(sys.argv[2]).resolve())
    else:
        unittest.main()
