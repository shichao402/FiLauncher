import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
// 两个页面：主窗口 index.html，快速启动面板 palette.html（单独打包，弹出时不用加载主界面的代码）。
const page=(name:string)=>fileURLToPath(new URL(`./${name}.html`,import.meta.url));
export default defineConfig({plugins:[react(),tailwind()],clearScreen:false,server:{host:"127.0.0.1",port:10018,strictPort:true},
  build:{rollupOptions:{input:{main:page("index"),palette:page("palette")}}}});
