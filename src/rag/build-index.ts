import { buildIndex, INDEX_PATH } from "./store.js";

const n = await buildIndex();
console.log(`Indexed ${n} help-center sections into ${INDEX_PATH}`);
