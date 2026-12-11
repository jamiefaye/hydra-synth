import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, createZip, memorySink, readZip } from './zip.js'

const bytes = async b => [...new Uint8Array(await b.arrayBuffer())]

test('crc32 is the usual one, and carries on', () => {
  const t = new TextEncoder()
  assert.equal(crc32(t.encode('123456789')), 0xCBF43926)
  assert.equal(crc32(t.encode('6789'), crc32(t.encode('12345'))), 0xCBF43926)
  assert.equal(crc32(new Uint8Array(0)), 0)
})

for (const zip64 of [false, true]) {
  test(`written and read again${zip64 ? ' (zip64)' : ''}`, async () => {
    const sink = memorySink(); const zip = createZip(sink, { zip64 })
    const when = new Date(2026, 11, 11, 21, 12, 30)
    await zip.add('hydra-assets.json', new Blob(['{"a":1}']), { date: when })
    await zip.add('assets/un chat é.jpg', new Blob([new Uint8Array([1, 2, 3, 250])]), { date: when })
    await zip.add('assets/empty.bin', new Blob([]))
    const done = await zip.close()
    const file = sink.blob()
    assert.equal(done.files, 3); assert.equal(done.bytes, file.size)
    const entries = await readZip(file)
    assert.deepEqual(entries.map(e => [e.name, e.size]), [['hydra-assets.json', 7], ['assets/un chat é.jpg', 4], ['assets/empty.bin', 0]])
    assert.equal(await (await entries[0].blob()).text(), '{"a":1}')
    assert.deepEqual(await bytes(await entries[1].blob('image/jpeg')), [1, 2, 3, 250])
    assert.equal((await entries[1].blob('image/jpeg')).type, 'image/jpeg')
    assert.equal((await entries[2].blob()).size, 0)
    assert.equal(entries[1].date.getTime(), when.getTime())
  })
}

test('the system\'s unzip reads what is written, and a deflated zip it makes is read', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hyv-zip-'))
  const sink = memorySink(); const zip = createZip(sink)
  await zip.add('a/hello.txt', new Blob(['hello hello hello hello']))
  await zip.add('b.bin', new Blob([new Uint8Array([9, 8, 7])]))
  await zip.close()
  const mine = join(dir, 'mine.zip')
  writeFileSync(mine, Buffer.from(await sink.blob().arrayBuffer()))
  try { execFileSync('unzip', ['-tq', mine]) } catch (e) { if (e.code === 'ENOENT') return t.skip('no unzip here'); throw e }
  assert.equal(execFileSync('unzip', ['-p', mine, 'a/hello.txt']).toString(), 'hello hello hello hello')
  // the other way: zip(1) deflates
  writeFileSync(join(dir, 'long.txt'), 'abc '.repeat(500))
  try { execFileSync('zip', ['-q', 'theirs.zip', 'long.txt'], { cwd: dir }) } catch (e) { if (e.code === 'ENOENT') return t.skip('no zip here'); throw e }
  const entries = await readZip(new Blob([readFileSync(join(dir, 'theirs.zip'))]))
  assert.equal(entries[0].method, 8)
  assert.equal(await (await entries[0].blob()).text(), 'abc '.repeat(500))
})

test('what is not a zip says so', async () => {
  await assert.rejects(readZip(new Blob(['hello'])), /not a zip/)
  await assert.rejects(readZip(new Blob([new Uint8Array(100)])), /not a zip/)
})
