# Критерий приёмки

Драйвер считается готовым, когда:

1. проходит контрактный suite `packages/core/src/storage/contract/*`
   («паспорт порта»; эталон семантики — memory-backend, ADR-096);
2. поддержаны эффективные выборки для методов `@future-backend` (лёгкие листинги
   без `messages`, фильтры/пагинация, транзакционные `consume`/`tryClaim`,
   уникальность `label`, prune по `ORDER BY`);
3. подключение работает через `storage.backend = postgres` без правок домена и
   роутов.

Границы этапа: maintenance (миграции/бэкап/restore), секреты в `dataDir` и
«ФС-периметр вне портов» (контент скиллов, промпты, аватары, audit `*.jsonl`,
workspace) остаются file-специфичными ([ADR-091](../../docs/arch_decisions/adr-091-backup-restore-transfer.md)/[ADR-092](../../docs/arch_decisions/adr-092-instance-lifecycle-maintenance.md)).
