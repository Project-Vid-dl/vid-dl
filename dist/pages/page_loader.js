export async function loadPage(page) {

  const container =
    document.getElementById(
      "dynamicPageContainer"
    );

  document
    .querySelectorAll(
      'script[data-dynamic-page]'
    )
    .forEach(s => s.remove());

  const html = await fetch(
    `./pages/${page}.html`
  ).then(r => r.text());

  container.innerHTML = html;

  const scripts =
    container.querySelectorAll("script");

  for (const oldScript of scripts) {

    const script =
      document.createElement("script");

    script.dataset.dynamicPage = "true";

    if (oldScript.type) {
      script.type = oldScript.type;
    }

    if (oldScript.src) {
      script.src = oldScript.src;
    } else {
      script.textContent =
        oldScript.textContent;
    }

    document.body.appendChild(script);

    oldScript.remove();

  }

}