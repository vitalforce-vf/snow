<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Снег поверх существующего рисунка</title>

<style>

   body {
        margin: 0;
        font-family: Georgia, 'Times New Roman', serif;
        color: #e6e9f5;
        background: #0b1026;   /* это фон САЙТА, а не снега */
    }

    /* ============================================================
       ЕДИНСТВЕННЫЙ БЛОК, КОТОРЫЙ НУЖНО ДОБАВИТЬ НА СВОЮ СТРАНИЦУ
       Прозрачный слой снега. Фона нет. Клики не перехватывает.
       ============================================================ */
    #snow-overlay {
        position: fixed;
        inset: 0;                    /* top/right/bottom/left: 0 */
        width: 100%;
        height: 100%;
        z-index: 9999;               /* поверх контента; поставьте 0 — будет под контентом */
        pointer-events: none;        /* клики проходят сквозь снег */
        background: transparent;     /* КЛЮЧЕВОЕ: никакого фона */
        overflow: hidden;
    }
    #snow-overlay canvas {
        display: block;
        background: transparent;
    }
</style>

<!-- Подключение Three.js как ES-модуля.
     Вариант A: CDN (r160 — single-file сборка).
     Вариант B (локально, r168+): положите рядом three.module.js И three.core.js,
     т.к. module-файл импортирует core-файл, и укажите "three": "./vendor/three.module.js" -->
<script type="importmap">
{
    "imports": {
        "three": "https://unpkg.com/three@0.160.0/build/three.module.js"
    }
}
</script>
</head>

<body>



    <!-- Слой снега: пустой div,canvas создаётся скриптом -->
    <div id="snow-overlay" aria-hidden="true"></div>

    <!-- Ваш существующий контент с рисунком 
    <section class="hero">
        <h1>Девять Сердец Яви</h1>
        <p>Метель ложится на невидимое стекло экрана: редкая шальная снежинка прилипает,
           держится мгновение и тает, стекая тонкой каплей вниз.</p>
        <div class="controls">
            <button onclick="SnowFX.destroy()">Убрать снег</button>
            <button onclick="SnowFX.init()">Вернуть снег</button>
            <button onclick="SnowFX.pause()">Пауза</button>
            <button onclick="SnowFX.resume()">Продолжить</button>
            <button onclick="SnowFX.spawnSticky()">Шальная снежинка</button>
        </div>
    </section>

    <section class="light-block">
        <h2>Светлый блок без снега поверх</h2>
        <p>Слой снега прозрачен и не мешает взаимодействию: кнопки, ссылки и формы работают как обычно.</p>
    </section>

-->
    <script type="module" src="./snow.js"></script>


</body>
</html>
