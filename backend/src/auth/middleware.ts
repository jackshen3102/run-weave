import type { Request, RequestHandler } from "express";
import type { AuthService } from "./service";

function getBearerToken(request: Request): string | null {
  const authorization = request.headers.authorization;
  if (!authorization) {
    return null;
  }

  const [scheme, token] = authorization.split(" ");
  if (!scheme || !token || scheme.toLowerCase() !== "bearer") {
    return null;
  }

  return token;
}

export function createRequireAuth(authService: AuthService): RequestHandler {
  return (req, res, next) => {
    const token = getBearerToken(req);
    if (!token || !authService.verifyAccessToken(token)) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    next();
  };
}

export function readBearerToken(request: Request): string | null {
  return getBearerToken(request);
}

// The Mac Link marks business requests, excluding probes and token refresh.
// Authenticate before parsing large bodies, even on newly registered routes.
// The marker can only add a check. Normal route permissions always apply.
export function requireLinkAuth(requireAuth: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (req.headers["x-runweave-link"] === "1") requireAuth(req, res, next);
    else next();
  };
}
