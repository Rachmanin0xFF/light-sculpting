'use strict';

// =============== Vertex Shaders =============== //

/**
 * Fullscreen triangle vertex shader. No vertex attributes needed.
 * Generates clip-space position and UV from gl_VertexID.
 *   ID 0 → (-1, -1), UV (0, 0)
 *   ID 1 → ( 3, -1), UV (2, 0)
 *   ID 2 → (-1,  3), UV (0, 2)
 */
export const fullscreenVert = `#version 300 es
precision mediump float;
out vec2 uv;
void main() {
    float x = float(gl_VertexID & 1) * 2.0;
    float y = float(gl_VertexID >> 1) * 2.0;
    gl_Position = vec4(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
    uv = vec2(x, y);
}
`;

/**
 * Transport vertex shader. Grid vertices in [0,1] are mapped to clip space
 * and displaced by the displacement texture.
 */
export const transportVert = `#version 300 es
precision mediump float;
layout(location = 0) in vec2 position;
uniform sampler2D displacements;
uniform float resolution;
out vec2 uv;
void main() {
    uv = position;
    gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);

    // Map vertex UV to displacement texel center
    // Displacement texture is (resolution+1) x (resolution+1)
    vec2 disp_coord = (uv * resolution + 0.5) / (resolution + 1.0);
    vec2 samp = texture(displacements, disp_coord).rg;
    gl_Position.xy += samp.xy;
}
`;

// =============== Fragment Shaders =============== //

export const copyFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D map;
void main() {
    outColor = texture(map, uv);
}
`;

export const blackFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
void main() {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

export const densityFrag = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform float resolution;
uniform sampler2D displacements;

float tri_area(vec2 v0, vec2 v1, vec2 v2) {
    return 0.5 * abs((v0.x*v1.y + v1.x*v2.y + v2.x*v0.y)
                    - (v0.y*v1.x + v1.y*v2.x + v2.y*v0.x));
}

void main() {
    outColor.a = 1.0;
    float disp_texel_width = 1.0 / (resolution + 1.0);
    vec2 disp_texel_center = gl_FragCoord.xy * disp_texel_width;

    float out_texel_width = 1.0 / resolution;

    vec2 t_00 = texture(displacements, disp_texel_center + vec2(0.0, 0.0) * disp_texel_width).rg;
    vec2 t_10 = texture(displacements, disp_texel_center + vec2(1.0, 0.0) * disp_texel_width).rg;
    vec2 t_11 = texture(displacements, disp_texel_center + vec2(1.0, 1.0) * disp_texel_width).rg;
    vec2 t_01 = texture(displacements, disp_texel_center + vec2(0.0, 1.0) * disp_texel_width).rg;

    vec2 c_00 = t_00 + vec2(-1.0, -1.0) * out_texel_width;
    vec2 c_10 = t_10 + vec2( 1.0, -1.0) * out_texel_width;
    vec2 c_11 = t_11 + vec2( 1.0,  1.0) * out_texel_width;
    vec2 c_01 = t_01 + vec2(-1.0,  1.0) * out_texel_width;

    float nominal_area = out_texel_width * out_texel_width * 4.0;
    float area = tri_area(c_00, c_10, c_11) + tri_area(c_00, c_11, c_01);

    // A nearly collapsed cell can land on a single MSAA sample and show up as a spurious
    // hotspot. 256 is the density at which a cell covers about one sample (8x8 texels, 4x MSAA).
    const float MAX_DENSITY = 256.0;
    outColor.rgb = vec3(min(nominal_area / max(area, 1e-20), MAX_DENSITY));
}
`;

export const transportFrag = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D densities;
uniform sampler2D source;
void main() {
    // One density per cell: interpolating between cells would not conserve light
    ivec2 size = textureSize(densities, 0);
    float density = texelFetch(densities, min(ivec2(uv * vec2(size)), size - 1), 0).r;
    outColor.r = density * texture(source, uv).r;
    outColor.a = 1.0;
}
`;

// Grid conventions for the shaders below:
//   cells: N x N texels, centers at (i + 0.5) / N  (densities, residuals, potentials)
//   nodes: (N+1) x (N+1) texels, at i / N          (displacements, gradients, flow)

export const subtractFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 outColor;
uniform sampler2D A;
uniform sampler2D B;
uniform float targetScale;
void main() {
    outColor = vec4(texture(A, uv).r * targetScale - texture(B, uv).r, 0.0, 0.0, 1.0);
}
`;

export const subtractMeanFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform sampler2D map;
uniform sampler2D mean; // 1x1
void main() {
    float v = texelFetch(map, ivec2(gl_FragCoord.xy), 0).r - texelFetch(mean, ivec2(0), 0).r;
    outColor = vec4(v, 0.0, 0.0, 1.0);
}
`;

// Halve the resolution by averaging 2x2 blocks. Preserves the mean exactly.
export const restrictFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform sampler2D map;
void main() {
    ivec2 p = 2 * ivec2(gl_FragCoord.xy);
    float v = texelFetch(map, p, 0).r
            + texelFetch(map, p + ivec2(1, 0), 0).r
            + texelFetch(map, p + ivec2(0, 1), 0).r
            + texelFetch(map, p + ivec2(1, 1), 0).r;
    outColor = vec4(0.25 * v, 0.0, 0.0, 1.0);
}
`;

// Sum of neighbor differences. Clamping the index mirrors the edge cell into a
// ghost cell, which is the homogeneous Neumann condition du/dn = 0.
const neumannLaplacian = `
float at(sampler2D u, ivec2 p) {
    return texelFetch(u, clamp(p, ivec2(0), textureSize(u, 0) - 1), 0).r;
}
float laplacian(sampler2D u, ivec2 p) {
    return at(u, p + ivec2(1, 0)) + at(u, p - ivec2(1, 0))
         + at(u, p + ivec2(0, 1)) + at(u, p - ivec2(0, 1)) - 4.0 * at(u, p);
}
`;

// Damped Jacobi for -laplacian(u) = f. Undamped Jacobi never removes the
// checkerboard mode, so it can't be used as a multigrid smoother.
export const smoothFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform float resolution;
uniform sampler2D u;
uniform sampler2D f;
${neumannLaplacian}
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float h2 = 1.0 / (resolution * resolution);
    float correction = 0.25 * (laplacian(u, p) + h2 * at(f, p));
    outColor = vec4(at(u, p) + 0.8 * correction, 0.0, 0.0, 1.0);
}
`;

export const residualFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform float resolution;
uniform sampler2D u;
uniform sampler2D f;
${neumannLaplacian}
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float r = at(f, p) + resolution * resolution * laplacian(u, p);
    outColor = vec4(r, 0.0, 0.0, 1.0);
}
`;

// Add the bilinearly interpolated coarse-grid error to the fine solution.
export const correctFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 outColor;
uniform sampler2D u;
uniform sampler2D coarse;
void main() {
    outColor = vec4(texture(u, uv).r + texture(coarse, uv).r, 0.0, 0.0, 1.0);
}
`;

// Cell potential -> node gradient. The clamped lookups make the normal component
// zero on the border while leaving the tangential component free.
export const gradientFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform float resolution;
uniform sampler2D map;
void main() {
    ivec2 hi = ivec2(gl_FragCoord.xy);
    ivec2 last = textureSize(map, 0) - 1;
    ivec2 a = clamp(hi - 1, ivec2(0), last);
    ivec2 b = clamp(hi, ivec2(0), last);
    float m00 = texelFetch(map, a, 0).r;
    float m10 = texelFetch(map, ivec2(b.x, a.y), 0).r;
    float m01 = texelFetch(map, ivec2(a.x, b.y), 0).r;
    float m11 = texelFetch(map, b, 0).r;
    vec2 g = 0.5 * resolution * vec2(m10 + m11 - m00 - m01, m01 + m11 - m00 - m10);
    outColor = vec4(g, 0.0, 1.0);
}
`;

// Pull the gradient back through the transport map: flow(x) = grad(T(x)) / density(x).
// The residual changes by -div(density * flow), so dividing by density makes bright and
// dark regions converge at the same rate. The floor keeps near-empty regions from overshooting.
// Displacements are in clip units, which are twice uv units.
export const calculateFlowFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform sampler2D gradient;
uniform sampler2D displacements;
uniform sampler2D densities;
uniform float resolution;
const float DENSITY_FLOOR = 1.0;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float density = texture(densities, vec2(p) / resolution).r;
    vec2 pos = vec2(p) / resolution + 0.5 * texelFetch(displacements, p, 0).rg;
    vec2 coord = (clamp(pos, 0.0, 1.0) * resolution + 0.5) / (resolution + 1.0);
    outColor = vec4(texture(gradient, coord).rg / max(density, DENSITY_FLOOR), 0.0, 1.0);
}
`;

// Node vectors -> negated cell divergence, the right-hand side of -laplacian(h) = -div(F).
export const divergenceFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform float resolution;
uniform float scale;
uniform sampler2D map;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec2 v00 = texelFetch(map, p, 0).rg;
    vec2 v10 = texelFetch(map, p + ivec2(1, 0), 0).rg;
    vec2 v01 = texelFetch(map, p + ivec2(0, 1), 0).rg;
    vec2 v11 = texelFetch(map, p + ivec2(1, 1), 0).rg;
    float div = 0.5 * resolution * (v10.x + v11.x - v00.x - v01.x + v01.y + v11.y - v00.y - v10.y);
    outColor = vec4(-scale * div, 0.0, 0.0, 1.0);
}
`;

// Step the displacements, with a little viscosity. Where light is strongly compressed, the
// mesh is finer than the residual's grid, so the residual can't see small folds and they
// would grow until the mesh tangles. The viscosity is uniform, which keeps the field curl-free.
export const updateDisplacementsFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform sampler2D displacements;
uniform sampler2D flow;
uniform float stepSize;
const float VISCOSITY = 0.02;

// Mirror across the border: the normal component is odd, so it stays zero there,
// and the tangential component is even, so it can slide.
vec2 neighbor(ivec2 p, ivec2 offset) {
    ivec2 q = p + offset;
    ivec2 inside = clamp(q, ivec2(0), textureSize(displacements, 0) - 1);
    if (q == inside) return texelFetch(displacements, q, 0).rg;
    vec2 mirrored = texelFetch(displacements, p - offset, 0).rg;
    return offset.x != 0 ? vec2(-mirrored.x, mirrored.y) : vec2(mirrored.x, -mirrored.y);
}

void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec2 d = texelFetch(displacements, p, 0).rg;
    vec2 average = 0.25 * (neighbor(p, ivec2(1, 0)) + neighbor(p, ivec2(-1, 0))
                         + neighbor(p, ivec2(0, 1)) + neighbor(p, ivec2(0, -1)));
    d += VISCOSITY * (average - d) + stepSize * texelFetch(flow, p, 0).rg;
    outColor = vec4(d, 0.0, 1.0);
}
`;

// Interpolate node data from a coarser grid, keeping border nodes on the border.
export const upsampleNodesFrag = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform sampler2D map;
uniform float resolution;
void main() {
    vec2 coarseNodes = vec2(textureSize(map, 0));
    vec2 pos = floor(gl_FragCoord.xy) / resolution;
    outColor = texture(map, (pos * (coarseNodes - 1.0) + 0.5) / coarseNodes);
}
`;

// =============== Display / Visualization Shaders =============== //

export const displayFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D map;
uniform float gain;
void main() {
    outColor.rgb = vec3(texture(map, uv).r * gain);
    outColor.a = 1.0;
}
`;

export const tonemapFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D map;
uniform float exposure;
void main() {
    float v = texture(map, uv).r * exposure;
    outColor.rgb = vec3(v / (1.0 + v));
    outColor.a = 1.0;
}
`;

export const diffVizFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D map;
uniform float gain;
void main() {
    float v = texture(map, uv).r * gain;
    float pos = max(v, 0.0);
    float neg = max(-v, 0.0);
    outColor = vec4(pos, 0.0, neg, 1.0);
    outColor.g = 0.1 + 0.2*sin(100.0 * v);
}
`;

export const displacementVizFrag = `#version 300 es
precision mediump float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D map;
void main() {
    vec3 t = texture(map, uv).rgb;
    outColor.rgb = -cos(400.4 * t) * 0.5 + vec3(0.5);
    if (t.x < 0.0) outColor.b = 1.0;
    outColor.a = 1.0;
}
`;