// Berlina on Authelia's sign-in page (added by NPM, see scripts/auth-theme.sh). Authelia's CSP allows
// scripts from its own origin, and NPM serves this file there.
// "Remember me" starts ticked, so the login service remembers people for a year (session.remember_me)
// instead of 2 idle hours. It is ticked once per form; unticking it stays unticked.
// A click while React is still setting the form up is undone by its next render, so it waits a moment and
// checks that the tick held (tried 2026-12-04: an immediate click didn't stick).
(function () {
  function tickWhenSettled(box, tries) {
    setTimeout(function () {
      if (!box.isConnected || box.checked) return;
      box.click(); // a real click, so Authelia's form state changes too
      if (tries > 1) tickWhenSettled(box, tries - 1);
    }, 400);
  }
  function look() {
    var box = document.getElementById('remember-checkbox');
    if (!box || box.getAttribute('data-berlina') === '1') return;
    box.setAttribute('data-berlina', '1');
    tickWhenSettled(box, 3);
  }
  new MutationObserver(look).observe(document.documentElement, { childList: true, subtree: true });
  look();
})();
