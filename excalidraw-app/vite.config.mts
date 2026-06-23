import path from "path";
import { createRequire } from "module";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import svgrPlugin from "vite-plugin-svgr";
import { ViteEjsPlugin } from "vite-plugin-ejs";
import { VitePWA } from "vite-plugin-pwa";
import checker from "vite-plugin-checker";
import { createHtmlPlugin } from "vite-plugin-html";
import Sitemap from "vite-plugin-sitemap";
import type { Plugin, ViteDevServer } from "vite";
import { woff2BrowserPlugin } from "../scripts/woff2/woff2-vite-plugins";
import { buildSelectionPrompt } from "./lib/agora-prompt";

const require = createRequire(import.meta.url);
const { RtcRole, RtcTokenBuilder } = require("agora-token");
const {
  AgoraClient,
  Agent,
  Area,
  DeepgramSTT,
  ExpiresIn,
  MiniMaxTTS,
  OpenAI,
} = require("agora-agents");

function generateChannelName() {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8);
  return `excalidraw-${timestamp}-${random}`;
}

async function readJsonBody(request: {
  [Symbol.asyncIterator](): AsyncIterableIterator<Buffer | string>;
}) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(
  response: {
    statusCode?: number;
    setHeader: (name: string, value: string) => void;
    end: (body: string) => void;
  },
  statusCode: number,
  payload: unknown,
) {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(payload));
}

function agoraDevApiPlugin(envVars: Record<string, string>): Plugin {
  return {
    name: "agora-dev-api",
    configureServer(server: ViteDevServer) {
      server.middlewares.use(async (req: any, res: any, next: any) => {
        if (!req.url || !req.method) {
          return next();
        }

        const requestUrl = new URL(req.url, "http://localhost");
        const { pathname } = requestUrl;
        const appId = envVars.NEXT_PUBLIC_AGORA_APP_ID;
        const appCertificate = envVars.NEXT_AGORA_APP_CERTIFICATE;
        const agentUid = envVars.NEXT_PUBLIC_AGENT_UID ?? "123456";

        if (pathname === "/api/generate-agora-token" && req.method === "GET") {
          if (!appId || !appCertificate) {
            return sendJson(res, 500, {
              error: "Agora credentials are not set",
            });
          }

          const uidStr = requestUrl.searchParams.get("uid");
          const parsedUid = uidStr ? parseInt(uidStr, 10) : Number.NaN;
          const uid =
            Number.isNaN(parsedUid) || parsedUid <= 0
              ? Math.floor(Math.random() * 9_999_000) + 1000
              : parsedUid;
          const channelName =
            requestUrl.searchParams.get("channel") || generateChannelName();
          const expirationTime = Math.floor(Date.now() / 1000) + 60 * 60;

          try {
            const token = RtcTokenBuilder.buildTokenWithRtm(
              appId,
              appCertificate,
              channelName,
              uid.toString(),
              RtcRole.PUBLISHER,
              expirationTime,
              expirationTime,
            );

            return sendJson(res, 200, {
              token,
              uid: uid.toString(),
              channel: channelName,
            });
          } catch (error) {
            console.error("Error generating Agora token:", error);
            return sendJson(res, 500, {
              error: "Failed to generate Agora token",
              details: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (pathname === "/api/invite-agent" && req.method === "POST") {
          try {
            if (!appId || !appCertificate) {
              return sendJson(res, 500, {
                error: "Agora credentials are not set",
              });
            }

            const body = (await readJsonBody(req)) as {
              requester_id?: string;
              channel_name?: string;
              selection_summary?:
                | {
                    prompt?: string;
                    focus?: "general" | "math";
                    primaryText?: string;
                  }
                | null;
            };

            const requesterId = body.requester_id?.trim();
            const channelName = body.channel_name?.trim();
            const selectionSummary = body.selection_summary ?? null;

            if (!requesterId || !channelName) {
              return sendJson(res, 400, {
                error: "channel_name and requester_id are required",
              });
            }

            const selectionPrompt = selectionSummary
              ? buildSelectionPrompt(selectionSummary)
              : "";
            const basePrompt = `You are a concise voice assistant helping the user understand content they selected in Excalidraw. The client may send the selected area as a single image attachment; inspect that image carefully and use it as the primary context. If the selection contains an equation or math expression, solve it clearly and directly, then show a short step-by-step explanation if useful. If the user says "tell me about it", explain the selected shapes or text in plain language. If the selection is ambiguous, say so and mention the clues you can see. Stay focused on the selected content unless the user asks for something else.`;
            const greeting = selectionSummary
              ? selectionSummary.focus === "math"
                ? "I can solve the selected equation. Ask me about it."
                : "I can help explain the selected content. Ask me about it."
              : envVars.NEXT_AGENT_GREETING ??
                "Hi, I’m ready to help. What would you like to explore?";

            const client = new AgoraClient({
              area: Area.US,
              appId,
              appCertificate,
            });

            const agent = new Agent({
              client,
              instructions: [basePrompt, selectionPrompt]
                .filter(Boolean)
                .join("\n\n"),
              greeting,
              failureMessage: "Please wait a moment.",
              maxHistory: 50,
              turnDetection: {
                config: {
                  speech_threshold: 0.5,
                  start_of_speech: {
                    mode: "vad",
                    vad_config: {
                      interrupt_duration_ms: 160,
                      prefix_padding_ms: 300,
                    },
                  },
                  end_of_speech: {
                    mode: "vad",
                    vad_config: {
                      silence_duration_ms: 480,
                    },
                  },
                },
              },
              advancedFeatures: { enable_rtm: true, enable_tools: true },
              parameters: {
                data_channel: "rtm",
                enable_error_message: true,
                enable_metrics: true,
              },
            })
              .withStt(
                new DeepgramSTT({
                  model: "nova-3",
                  language: "en",
                }),
              )
              .withLlm(
                new OpenAI({
                  model: "gpt-4o-mini",
                  greetingMessage: greeting,
                  failureMessage: "Please wait a moment.",
                  maxHistory: 15,
                  params: {
                    max_tokens: 1024,
                    temperature: 0.7,
                    top_p: 0.95,
                  },
                }),
              )
              .withTts(
                new MiniMaxTTS({
                  model: "speech_2_6_turbo",
                  voiceId: "English_captivating_female1",
                }),
              );

            const session = agent.createSession({
              name: `excalidraw-${Date.now()}-${Math.random()
                .toString(36)
                .substring(2, 8)}`,
              channel: channelName,
              agentUid,
              remoteUids: [requesterId],
              idleTimeout: 30,
              expiresIn: ExpiresIn.hours(1),
              debug: false,
            });

            const agentId = await session.start();

            return sendJson(res, 200, {
              agent_id: agentId,
              create_ts: Math.floor(Date.now() / 1000),
              state: "RUNNING",
            });
          } catch (error) {
            console.error("Error starting conversation:", error);
            return sendJson(res, 500, {
              error:
                error instanceof Error
                  ? error.message
                  : "Failed to start conversation",
            });
          }
        }

        if (pathname === "/api/stop-conversation" && req.method === "POST") {
          try {
            if (!appId || !appCertificate) {
              return sendJson(res, 500, {
                error: "Agora credentials are not set",
              });
            }

            const body = (await readJsonBody(req)) as { agent_id?: string };
            const agentId = body.agent_id?.trim();
            if (!agentId) {
              return sendJson(res, 400, { error: "agent_id is required" });
            }

            const client = new AgoraClient({
              area: Area.US,
              appId,
              appCertificate,
            });

            try {
              await client.stopAgent(agentId);
            } catch (error) {
              const maybeErr = error as {
                statusCode?: number;
                body?: { detail?: string; reason?: string };
                message?: string;
              };
              const detail =
                maybeErr.body?.detail?.toLowerCase() ??
                maybeErr.message?.toLowerCase() ??
                "";
              if (
                maybeErr.statusCode === 404 ||
                detail.includes("already in the process of shutting down")
              ) {
                return sendJson(res, 200, {
                  success: true,
                  state: "already-stopping",
                });
              }
              throw error;
            }

            return sendJson(res, 200, { success: true });
          } catch (error) {
            console.error("Error stopping conversation:", error);
            return sendJson(res, 500, {
              error:
                error instanceof Error
                  ? error.message
                  : "Failed to stop conversation",
            });
          }
        }

        return next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // To load .env variables
  const envVars = loadEnv(mode, `../`, "");
  // https://vitejs.dev/config/
  return {
    server: {
      port: Number(envVars.VITE_APP_PORT || 3000),
      // open the browser
      open: true,
    },
    // We need to specify the envDir since now there are no
    //more located in parallel with the vite.config.ts file but in parent dir
    envDir: "../",
    define: {
      "import.meta.env.VITE_PUBLIC_AGORA_APP_ID": JSON.stringify(
        envVars.NEXT_PUBLIC_AGORA_APP_ID ?? "",
      ),
      "import.meta.env.VITE_PUBLIC_AGENT_UID": JSON.stringify(
        envVars.NEXT_PUBLIC_AGENT_UID ?? "123456",
      ),
    },
    resolve: {
      alias: [
        {
          find: /^@excalidraw\/common$/,
          replacement: path.resolve(
            __dirname,
            "../packages/common/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/common\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/common/src/$1"),
        },
        {
          find: /^@excalidraw\/element$/,
          replacement: path.resolve(
            __dirname,
            "../packages/element/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/element\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/element/src/$1"),
        },
        {
          find: /^@excalidraw\/excalidraw$/,
          replacement: path.resolve(
            __dirname,
            "../packages/excalidraw/index.tsx",
          ),
        },
        {
          find: /^@excalidraw\/excalidraw\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/excalidraw/$1"),
        },
        {
          find: /^@excalidraw\/math$/,
          replacement: path.resolve(__dirname, "../packages/math/src/index.ts"),
        },
        {
          find: /^@excalidraw\/math\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/math/src/$1"),
        },
        {
          find: /^@excalidraw\/utils$/,
          replacement: path.resolve(
            __dirname,
            "../packages/utils/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/utils\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/utils/src/$1"),
        },
        {
          find: /^@excalidraw\/fractional-indexing$/,
          replacement: path.resolve(
            __dirname,
            "../packages/fractional-indexing/src/index.ts",
          ),
        },
      ],
    },
    build: {
      outDir: "build",
      rollupOptions: {
        output: {
          assetFileNames(chunkInfo) {
            if (chunkInfo?.name?.endsWith(".woff2")) {
              const family = chunkInfo.name.split("-")[0];
              return `fonts/${family}/[name][extname]`;
            }

            return "assets/[name]-[hash][extname]";
          },
          // Creating separate chunk for locales except for en and percentages.json so they
          // can be cached at runtime and not merged with
          // app precache. en.json and percentages.json are needed for first load
          // or fallback hence not clubbing with locales so first load followed by offline mode works fine. This is how CRA used to work too.
          manualChunks(id) {
            if (
              id.includes("packages/excalidraw/locales") &&
              id.match(/en.json|percentages.json/) === null
            ) {
              const index = id.indexOf("locales/");
              // Taking the substring after "locales/"
              return `locales/${id.substring(index + 8)}`;
            }

            if (id.includes("@excalidraw/mermaid-to-excalidraw")) {
              return "mermaid-to-excalidraw";
            }

            if (id.includes("@codemirror/") || id.includes("@lezer/")) {
              return "codemirror.chunk";
            }
          },
        },
      },
      sourcemap: true,
      // don't auto-inline small assets (i.e. fonts hosted on CDN)
      assetsInlineLimit: 0,
    },
    plugins: [
      agoraDevApiPlugin(envVars),
      Sitemap({
        hostname: "https://excalidraw.com",
        outDir: "build",
        changefreq: "monthly",
        // its static in public folder
        generateRobotsTxt: false,
      }),
      woff2BrowserPlugin(),
      react(),
      checker({
        typescript: true,
        eslint:
          envVars.VITE_APP_ENABLE_ESLINT === "false"
            ? undefined
            : { lintCommand: 'eslint "./**/*.{js,ts,tsx}"' },
        overlay: {
          initialIsOpen: envVars.VITE_APP_COLLAPSE_OVERLAY === "false",
          badgeStyle: "margin-bottom: 4rem; margin-left: 1rem",
        },
      }),
      svgrPlugin(),
      ViteEjsPlugin(),
      VitePWA({
        registerType: "autoUpdate",
        devOptions: {
          /* set this flag to true to enable in Development mode */
          enabled: envVars.VITE_APP_ENABLE_PWA === "true",
        },

        workbox: {
          // don't precache fonts, locales and separate chunks
          globIgnores: [
            "fonts.css",
            "**/locales/**",
            "service-worker.js",
            "**/*.chunk-*.js",
            // CodeMirrorEditor can't be assigned a `.chunk` name via
            // manualChunks because Rollup would hoist shared deps (React)
            // via a static import from the main bundle, defeating lazy
            // loading. So we exclude it by name instead.
            "**/CodeMirrorEditor-*.js",
          ],
          runtimeCaching: [
            {
              urlPattern: new RegExp(".+.woff2"),
              handler: "CacheFirst",
              options: {
                cacheName: "fonts",
                expiration: {
                  maxEntries: 1000,
                  maxAgeSeconds: 60 * 60 * 24 * 90, // 90 days
                },
                cacheableResponse: {
                  // 0 to cache "opaque" responses from cross-origin requests (i.e. CDN)
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: new RegExp("fonts.css"),
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: "fonts",
                expiration: {
                  maxEntries: 50,
                },
              },
            },
            {
              urlPattern: new RegExp("locales/[^/]+.js"),
              handler: "CacheFirst",
              options: {
                cacheName: "locales",
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // <== 30 days
                },
              },
            },
            {
              urlPattern: new RegExp("(.chunk-.+|CodeMirrorEditor-.+)\\.js"),
              handler: "CacheFirst",
              options: {
                cacheName: "chunk",
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: 60 * 60 * 24 * 90, // <== 90 days
                },
              },
            },
          ],
          maximumFileSizeToCacheInBytes: 2.3 * 1024 ** 2, // 2.3MB
        },
        manifest: {
          short_name: "Excalidraw",
          name: "Excalidraw",
          description:
            "Excalidraw is a whiteboard tool that lets you easily sketch diagrams that have a hand-drawn feel to them.",
          icons: [
            {
              src: "android-chrome-192x192.png",
              sizes: "192x192",
              type: "image/png",
            },
            {
              src: "apple-touch-icon.png",
              type: "image/png",
              sizes: "180x180",
            },
            {
              src: "favicon-32x32.png",
              sizes: "32x32",
              type: "image/png",
            },
            {
              src: "favicon-16x16.png",
              sizes: "16x16",
              type: "image/png",
            },
          ],
          start_url: "/",
          id: "excalidraw",
          display: "standalone",
          theme_color: "#121212",
          background_color: "#ffffff",
          file_handlers: [
            {
              action: "/",
              accept: {
                "application/vnd.excalidraw+json": [".excalidraw"],
              },
            },
          ],
          share_target: {
            action: "/web-share-target",
            method: "POST",
            enctype: "multipart/form-data",
            params: {
              files: [
                {
                  name: "file",
                  accept: [
                    "application/vnd.excalidraw+json",
                    "application/json",
                    ".excalidraw",
                  ],
                },
              ],
            },
          },
          screenshots: [
            {
              src: "/screenshots/virtual-whiteboard.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/wireframe.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/illustration.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/shapes.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/collaboration.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/export.png",
              type: "image/png",
              sizes: "462x945",
            },
          ],
        },
      }),
      createHtmlPlugin({
        minify: true,
      }),
    ],
    publicDir: "../public",
  };
});
