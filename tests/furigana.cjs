const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const env = { window: {} };
for (const name of ['questions', 'word-readings']) vm.runInNewContext(fs.readFileSync(`js/${name}.js`, 'utf8'), env);
const questions = env.window.KanjiQuestions.parseQuestions(fs.readFileSync('data/kanji_400_final.csv', 'utf8'));
const gradeOne = new Set(questions.map(q => q.target));
const normalize = s => s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
const readings = env.window.WORD_READINGS;
assert.equal(Object.keys(readings).length, 400);
let withoutHints = 0;
for (const q of questions) {
  const parts = readings[q.id];
  assert.equal(parts.map(([t]) => t).join(''), q.word);
  // 「木のみ」など補助読みが未登録の語には、学年外の字がないことを確認する。
  if (!parts.some(([, r]) => r)) {
    withoutHints++;
    assert([...q.word].every(t => !/\p{Script=Han}/u.test(t) || gradeOne.has(t)), q.word);
  } else {
    assert.equal(normalize(parts.map(([t, r]) => r || t).join('')), normalize(q.correct), q.word);
  }
}
assert.equal(withoutHints, 55);

(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    const p = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    // 実際のCSVから指定した1問を出題し、ランダムな出題順に依存しないようにする。
    await p.route('**/js/questions.js*', route => route.fulfill({
      contentType: 'application/javascript',
      body: fs.readFileSync('js/questions.js', 'utf8') + `
        const pickOne = items => items.filter(q => q.id === window.testId);
        window.KanjiQuestions = {
          ...KanjiQuestions,
          pickFocusedQuestions: ({questions}) => pickOne(questions),
          shuffle: items => items.length === 400 ? pickOne(items) : items.slice()
        };`
    }));
    await p.goto('http://127.0.0.1:8000/?teacher-test=1');
    await p.locator('.title-start').click();
    await p.selectOption('#cls', '1');
    await p.selectOption('#num', '1');
    await p.evaluate(() => startLogin());

    const ruby = p.locator('.question rt');
    const stone = p.getByRole('button', { name: '石', exact: true });
    await p.evaluate(() => toggle('小'));
    await p.evaluate(() => { window.testId = 13; begin('practice'); });
    assert.deepEqual(await ruby.allTextContents(), ['いし']);
    await p.evaluate(() => answer(0));
    assert.deepEqual(await ruby.allTextContents(), ['いし']);
    await p.evaluate(() => nav('select'));
    await stone.click();
    await p.waitForSelector('.kanji.on[aria-label="石"]');
    await p.reload();
    await p.locator('.title-start').click();
    assert.equal(await stone.getAttribute('aria-pressed'), 'true');
    await p.evaluate(() => { window.testId = 13; begin('practice'); });
    assert.equal(await ruby.count(), 0);
    const compoundIds = questions.filter(q => readings[q.id].some(([t, r]) => r && t.length > 1)).map(q => q.id);
    for (const id of compoundIds) {
      await p.evaluate(id => { window.testId = id; begin('practice'); }, id);
      assert.equal(await ruby.count(), 0, `熟字訓 No.${id}`);
    }
    await p.evaluate(() => { nav('select'); return selectAll(false); });

    // 先生用入力テストは未選択の対象字も出題する。80字の読みが漏れないことを全問検査する。
    const rendered = await p.evaluate(ids => ids.map(id => {
      window.testId = id;
      begin('teacherTest');
      const card = document.querySelector('.kana-play');
      const hints = [...card.querySelectorAll('.question ruby')].map(el => [el.firstChild.textContent, el.querySelector('rt').textContent]);
      return { id: Number(card.dataset.questionId), hints };
    }), questions.map(q => q.id));
    for (const [i, q] of questions.entries()) {
      const extra = [...q.word].filter(t => /\p{Script=Han}/u.test(t) && !gradeOne.has(t));
      const expected = extra.map(t => [t, readings[q.id].find(([text]) => text === t)[1]]);
      assert.deepEqual(rendered[i], { id: q.id, hints: expected }, q.word);
    }
    assert.equal(rendered.filter(q => q.hints.length).length, 42);

    await p.evaluate(() => { window.testId = 3; begin('teacherTest'); });
    assert.deepEqual(await ruby.allTextContents(), ['よう']);
    assert(await ruby.isVisible());
    assert(!await p.locator('.remember-reading').isVisible());
    await p.evaluate(() => { kanaKey('あ'); return kanaSubmit(); });
    assert.deepEqual(await ruby.allTextContents(), ['よう']);
    assert.equal(await p.locator('.remember-reading').innerText(), 'もくようび');
    const verdict = await p.locator('.feedback').boundingBox();
    assert((await ruby.boundingBox()).y >= verdict.y + verdict.height);
    await p.getByRole('button', { name: 'まちがえた もんだいを ふくしゅう' }).click();
    assert.deepEqual(await p.locator('.kana-play .question rt').allTextContents(), ['よう']);
    assert(!await p.locator('.remember-reading').isVisible());
    console.log('PASS: 400 input questions, 42 with extra-grade ruby, feedback, review and 小石 selection after reload');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
