/* Registers the offline copy (sw.js at the site root) and asks the browser to
 * keep it. The worker does the rest: it stores every edition and its pictures,
 * newest first, under a 450 MB ceiling. Pages that predate this script are
 * covered too once any newer page has registered the worker. */
(function () {
  "use strict";
  if (!("serviceWorker" in navigator) || !document.currentScript) return;
  var root = new URL("../", document.currentScript.src);
  var workerUrl = new URL("sw.js", root);

  window.addEventListener("load", function () {
    navigator.serviceWorker.register(workerUrl.href, { scope: root.pathname })
      .then(function (registration) {
        // Without this the browser may clear the copy under storage pressure.
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
        var worker = registration.active || registration.waiting || registration.installing;
        // The worker throttles itself to one refresh every 30 minutes.
        if (worker && navigator.onLine) worker.postMessage({ type: "sync" });
      })
      .catch(function () { /* the site still works online */ });
  });
})();
