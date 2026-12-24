"use strict";
const params = new URLSearchParams(location.search);
const next = params.get("next") || (location.pathname === "/login" ? "/" : location.pathname + location.search);
document.getElementById("login-next").value = next.startsWith("/") && !next.startsWith("//") ? next : "/";
document.getElementById("login-error").hidden = params.get("error") !== "1";
