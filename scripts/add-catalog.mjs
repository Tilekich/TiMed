import { readFile, writeFile } from 'node:fs/promises';
import { validateCatalogEntry } from '../js/catalog-validation.js';

const source = process.argv[2];
if (!source) {
  console.error('Использование: npm.cmd run catalog:add -- путь/к/проверенной-записи.json');
  process.exitCode = 1;
} else {
  try {
    const catalogPath = new URL('../data/medications.json', import.meta.url);
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    const entry = JSON.parse(await readFile(source, 'utf8'));
    if (!Array.isArray(catalog)) throw new Error('Каталог должен быть массивом');
    const issue = validateCatalogEntry(entry, catalog);
    if (issue) throw new Error(issue);
    catalog.push(entry);
    await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
    console.log(`Добавлена проверенная запись ${entry.id}. Проверьте diff перед коммитом.`);
  } catch (error) {
    console.error(`Каталог не изменён: ${error.message}`);
    process.exitCode = 1;
  }
}
