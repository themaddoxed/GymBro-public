# Происхождение материалов каталога

Карточки каталога и разминка используют собственные русские инструкции GymBro. Для шести упражнений поля `source.reference` фиксируют соответствующие записи Free Exercise DB и закреплённую ревизию. Обычный вис двумя руками, негативное подтягивание и разминка — собственные записи без внешней ссылки. Все карточки текстовые. Фотографии и другие сторонние медиа в сборку не включены. Заявленная источником Unlicense приводится для справочных записей. Происхождение фотографий рассмотрено в [ограничениях публикации](release-constraints.md). [Закреплённая лицензия источника](https://github.com/yuhonas/free-exercise-db/blob/f00c92c7dcf1216a928a52c3706c7ce8e2f71ed5/LICENSE.md)

Каталог входит в приложение через обычный импорт TypeScript. Браузерный сценарий раскрывает карточки из сборки, проверяет отсутствие внешних запросов и проверяет оба условия карточки горизонтальной тяги. Подтверждённая пригодность опоры для нагрузки в направлении тяги допускает её использование. Отдельные напольные брусья без такого подтверждения исключены. Карточка остаётся справочной. Предоставленный журнал CI относится к редакции до этих изменений. Для изменённых файлов тесты и сборка не запускались, поскольку в среде подготовки ответа недоступен терминал.

В предоставленной редакции спецификации §8 требует проверенную разминку, но не содержит текста карточки или ссылки на утверждённый материал. Браузерный сценарий сверяет отображаемый текст с текущей редакцией карточки. Для подтверждения согласования нужен утверждённый текст с версией или ссылка на него.

AC14 остаётся открытым. Предоставленный экран «Сегодня» проверяет доступ к хранилищу и показывает заглушку плана. Для сквозной проверки нужен рабочий сценарий тренировки с отключением дополнительного блока, сохранением результата подтягиваний и расчётом следующего плана по действующим правилам прогрессии. Проверки метаданных каталога сохраняются как проверки состава упражнений.

## Локальная копия Unlicense

```text
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>
```
