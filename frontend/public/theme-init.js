(function () {
  try {
    var stored = localStorage.getItem('color-scheme');
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', stored === 'dark' || stored === 'light' ? stored : 'light');
    }
  } catch (e) {
    // Ignore storage access errors in restricted privacy contexts
  }
})();
