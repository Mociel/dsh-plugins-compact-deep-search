import { total } from './src/calc.mjs'
const got = total([{ price: 20 }, { price: 22 }])
if (got === 42) { console.log('PASS: EXPECT 42') } else { console.log(`FAIL: got ${got}`); process.exit(1) }
