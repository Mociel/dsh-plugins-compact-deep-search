const lines = []
for (let i = 1; i <= 400; i += 1) {
  const n = String(i).padStart(4, '0')
  if (i === 395) { lines.push('MARKER: SH-TAIL-2087-NB'); continue }
  lines.push(`[DUMP-${n}] unit=${(i * 37) % 991} status=ok detail=${"y".repeat(40)}`)
}
console.log(lines.join('\n'))
