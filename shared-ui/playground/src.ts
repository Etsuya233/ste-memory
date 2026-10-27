/// <reference types="vite/client" />
import "@ste/ui/styles.css";
import "./style.css";
import { mount } from "../fixtures/consumer";

mount(document.getElementById("a")!, "a");
mount(document.getElementById("b")!, "b");
