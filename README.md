# GARGANTUA

> *"Do not go gentle into that good night."*

Raytracer relativístico **em tempo real** de um buraco negro de Schwarzschild, rodando direto no navegador. Cada pixel integra uma geodésica nula na métrica de Schwarzschild (RS = 1, c = G = 1) dentro de um fragment shader GLSL — nada é pré-renderizado.

![Aproximação da câmera ao buraco negro, renderizada em tempo real](docs/approach.gif)

## Física

- **Lente gravitacional**: geodésicas nulas integradas por pixel com a aceleração exata de fótons de Schwarzschild
- **Disco de acreção** com beaming Doppler (relatividade especial) e redshift gravitacional — por isso um lado do disco brilha mais que o outro
- **Anel de fótons** no parâmetro de impacto crítico
- **Céu estelar lensado** atrás do horizonte de eventos

## Rodando

É um site estático, sem build. Basta servir a pasta:

```bash
python3 -m http.server 8000
# ou: npx serve
```

e abrir `http://localhost:8000`.

## Controles

| Tecla / Ação | Efeito |
|---|---|
| Arrastar | Orbitar a câmera |
| Scroll / pinch | Zoom |
| `C` | Sequência cinematográfica on/off |
| `1`–`4` | Vistas: poster, edge-on, polar, close |
| `M` | Trilha sonora on/off |
| `P` | Console de parâmetros (inclinação do disco, brilho, Doppler…) |
| `H` | HUD on/off |

## Parâmetros de URL

| Parâmetro | Descrição |
|---|---|
| `?q=minimal\|standard\|high\|cinematic` | Perfil de qualidade (200×0.75dpr lite / 200 / 320 / 460 passos) |
| `?cam=poster\|edge\|polar\|close` | Começa numa vista fixa |
| `?nocine` | Desliga a sequência cinematográfica |
| `?ctime=N` | Entra na sequência cinematográfica no segundo N |
| `?steps=N` | Força o número de passos de integração |
| `?fps=30` | Liga a trava de 30 FPS desde o início |
| `?scale=0.5` | Fixa a escala interna de render (dev) |
| `?shot` | Modo still determinístico e supersampled (para capturas; `&dump` expõe o PNG no DOM) |
| `?bench=N` | Publica o FPS no título após N segundos |

## Stack

- [three.js](https://threejs.org/) como camada WebGL (fullscreen quad, sem geometria 3D)
- GLSL puro para a integração das geodésicas e o shading do disco
- `UnrealBloomPass` para o glow do disco
- HUD e console de parâmetros em HTML/CSS puro
- Trilha sonora original em `audio/`

## Performance adaptativa

A qualidade se ajusta sozinha, numa escada que nunca realoca buffers no meio do voo (realocação era o que piscava a tela em máquinas fracas):

1. **Escala de render contínua** — o raytracer desenha numa sub-região (viewport) de um buffer fixo, de 100% até 30%, ajustada a cada segundo; o pós-processamento roda sempre em resolução cheia.
2. **Trava de 30 FPS** — se nem a escala mínima segura 60, o frame pacing trava em 30 estáveis (melhor que oscilar entre 40 e 55).
3. **Downgrade de perfil** — persistindo abaixo de 24 FPS, desce um perfil automaticamente até o MINIMAL: 0.75 dpr, bloom desligado, céu e disco com noise barato e composite de passada única (feito para GL por software / máquinas sem GPU dedicada).

O integrador também usa passo adaptativo: fino perto da esfera de fótons, largo no campo fraco — mesma imagem (diferença média < 0,4% validada pixel a pixel), fração do custo por raio.
