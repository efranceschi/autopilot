import assert from "node:assert/strict";
import { descontoPorQuantidade as desconto } from "./src/precos.js";

if (process.argv[2] === "basico") {
  assert.equal(desconto(10000, 10), 700);
  assert.equal(desconto(20000, 50), 1400);
  assert.equal(desconto(10000, 9), 0);
} else {
  assert.equal(desconto(1015, 10), 72); // 71,05
  assert.equal(desconto(1010, 12), 71); // 70,7
  assert.equal(desconto(10000, 10), 700); // exato: não sobe
}
