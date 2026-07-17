import { and, desc, eq, inArray } from 'drizzle-orm';
import { AccessRoleIds, ResourceType, PermissionBits } from 'librechat-data-provider';

import type { Types, DeleteResult } from 'mongoose';
import type { IAccessRole } from '~/types';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { accessRoles } from '~/db/schema';
import { RoleBits } from '~/common';

type AccessRoleRow = typeof accessRoles.$inferSelect;

/** Boundary cast mirroring mongoose `.lean<T>()`: a PG row presented as the client-contract type. */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps an `access_roles` row to the lean `IAccessRole` read contract (`_id` string). */
function toAccessRoleDoc(row: AccessRoleRow): IAccessRole {
  return toLean<IAccessRole>(
    stripNulls({
      _id: row.id,
      accessRoleId: row.accessRoleId,
      name: row.name,
      description: row.description,
      resourceType: row.resourceType,
      permBits: row.permBits,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Maps an update payload to the columns it sets (never `tenant_id`). */
function mapAccessRoleColumns(
  data: Partial<IAccessRole>,
): Partial<typeof accessRoles.$inferInsert> {
  const cols: Partial<typeof accessRoles.$inferInsert> = {};
  if (data.accessRoleId !== undefined) {
    cols.accessRoleId = String(data.accessRoleId);
  }
  if (data.name !== undefined) {
    cols.name = data.name;
  }
  if (data.description !== undefined) {
    cols.description = data.description;
  }
  if (data.resourceType !== undefined) {
    cols.resourceType = data.resourceType;
  }
  if (data.permBits !== undefined) {
    cols.permBits = data.permBits;
  }
  return cols;
}

/** Builds a full insert row from a create payload (required columns are caller-guaranteed). */
function toInsertValues(data: Partial<IAccessRole>): typeof accessRoles.$inferInsert {
  return {
    accessRoleId: String(data.accessRoleId),
    name: data.name as string,
    description: data.description,
    resourceType: data.resourceType,
    permBits: data.permBits as number,
    tenantId: getInsertTenantId(),
  };
}

export function createAccessRoleMethods(_mongoose: typeof import('mongoose')): {
  createRole: (roleData: Partial<IAccessRole>) => Promise<IAccessRole>;
  updateRole: (
    accessRoleId: string | Types.ObjectId,
    updateData: Partial<IAccessRole>,
  ) => Promise<IAccessRole | null>;
  deleteRole: (accessRoleId: string | Types.ObjectId) => Promise<DeleteResult>;
  getAllRoles: () => Promise<IAccessRole[]>;
  findRoleById: (roleId: string | Types.ObjectId) => Promise<IAccessRole | null>;
  seedDefaultRoles: () => Promise<Record<string, IAccessRole>>;
  findRoleByIdentifier: (accessRoleId: string | Types.ObjectId) => Promise<IAccessRole | null>;
  getRoleForPermissions: (
    resourceType: string,
    permBits: PermissionBits | RoleBits,
  ) => Promise<IAccessRole | null>;
  findRoleByPermissions: (
    resourceType: string,
    permBits: PermissionBits | RoleBits,
  ) => Promise<IAccessRole | null>;
  findRolesByResourceType: (resourceType: string) => Promise<IAccessRole[]>;
} {
  /**
   * Find an access role by its ID
   * @param roleId - The role ID
   * @returns The role document or null if not found
   */
  async function findRoleById(roleId: string | Types.ObjectId): Promise<IAccessRole | null> {
    const [row] = await getDb()
      .select()
      .from(accessRoles)
      .where(eq(accessRoles.id, String(roleId)))
      .limit(1);
    return row ? toAccessRoleDoc(row) : null;
  }

  /**
   * Find an access role by its unique identifier
   * @param accessRoleId - The unique identifier (e.g., "agent_viewer")
   * @returns The role document or null if not found
   */
  async function findRoleByIdentifier(
    accessRoleId: string | Types.ObjectId,
  ): Promise<IAccessRole | null> {
    const [row] = await getDb()
      .select()
      .from(accessRoles)
      .where(eq(accessRoles.accessRoleId, String(accessRoleId)))
      .limit(1);
    return row ? toAccessRoleDoc(row) : null;
  }

  /**
   * Find all access roles for a specific resource type
   * @param resourceType - The type of resource ('agent', 'project', 'file')
   * @returns Array of role documents
   */
  async function findRolesByResourceType(resourceType: string): Promise<IAccessRole[]> {
    const rows = await getDb()
      .select()
      .from(accessRoles)
      .where(eq(accessRoles.resourceType, resourceType));
    return rows.map(toAccessRoleDoc);
  }

  /**
   * Find an access role by resource type and permission bits
   * @param resourceType - The type of resource
   * @param permBits - The permission bits (use PermissionBits or RoleBits enum)
   * @returns The role document or null if not found
   */
  async function findRoleByPermissions(
    resourceType: string,
    permBits: PermissionBits | RoleBits,
  ): Promise<IAccessRole | null> {
    const [row] = await getDb()
      .select()
      .from(accessRoles)
      .where(and(eq(accessRoles.resourceType, resourceType), eq(accessRoles.permBits, permBits)))
      .limit(1);
    return row ? toAccessRoleDoc(row) : null;
  }

  /**
   * Create a new access role
   * @param roleData - Role data (accessRoleId, name, description, resourceType, permBits)
   * @returns The created role document
   */
  async function createRole(roleData: Partial<IAccessRole>): Promise<IAccessRole> {
    const [row] = await getDb().insert(accessRoles).values(toInsertValues(roleData)).returning();
    return toAccessRoleDoc(row);
  }

  /**
   * Update an existing access role
   * @param accessRoleId - The unique identifier of the role to update
   * @param updateData - Data to update
   * @returns The updated role document or null if not found
   */
  async function updateRole(
    accessRoleId: string | Types.ObjectId,
    updateData: Partial<IAccessRole>,
  ): Promise<IAccessRole | null> {
    const [row] = await getDb()
      .update(accessRoles)
      .set(mapAccessRoleColumns(updateData))
      .where(eq(accessRoles.accessRoleId, String(accessRoleId)))
      .returning();
    return row ? toAccessRoleDoc(row) : null;
  }

  /**
   * Delete an access role
   * @param accessRoleId - The unique identifier of the role to delete
   * @returns The result of the delete operation
   */
  async function deleteRole(accessRoleId: string | Types.ObjectId): Promise<DeleteResult> {
    const result = await getDb()
      .delete(accessRoles)
      .where(eq(accessRoles.accessRoleId, String(accessRoleId)));
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  /**
   * Get all predefined roles
   * @returns Array of all role documents
   */
  async function getAllRoles(): Promise<IAccessRole[]> {
    const rows = await getDb().select().from(accessRoles);
    return rows.map(toAccessRoleDoc);
  }

  /**
   * Seed default roles if they don't exist. Existing rows are preserved (ON CONFLICT DO NOTHING).
   * @returns Object mapping accessRoleId → role document
   */
  async function seedDefaultRoles(): Promise<Record<string, IAccessRole>> {
    const defaultRoles: Array<Partial<IAccessRole>> = [
      {
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        name: 'com_ui_role_viewer',
        description: 'com_ui_role_viewer_desc',
        resourceType: ResourceType.AGENT,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        name: 'com_ui_role_editor',
        description: 'com_ui_role_editor_desc',
        resourceType: ResourceType.AGENT,
        permBits: RoleBits.EDITOR,
      },
      {
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        name: 'com_ui_role_owner',
        description: 'com_ui_role_owner_desc',
        resourceType: ResourceType.AGENT,
        permBits: RoleBits.OWNER,
      },
      {
        accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER,
        name: 'com_ui_role_viewer',
        description: 'com_ui_role_viewer_desc',
        resourceType: ResourceType.PROMPTGROUP,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.PROMPTGROUP_EDITOR,
        name: 'com_ui_role_editor',
        description: 'com_ui_role_editor_desc',
        resourceType: ResourceType.PROMPTGROUP,
        permBits: RoleBits.EDITOR,
      },
      {
        accessRoleId: AccessRoleIds.PROMPTGROUP_OWNER,
        name: 'com_ui_role_owner',
        description: 'com_ui_role_owner_desc',
        resourceType: ResourceType.PROMPTGROUP,
        permBits: RoleBits.OWNER,
      },
      {
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        name: 'com_ui_mcp_server_role_viewer',
        description: 'com_ui_mcp_server_role_viewer_desc',
        resourceType: ResourceType.MCPSERVER,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        name: 'com_ui_mcp_server_role_editor',
        description: 'com_ui_mcp_server_role_editor_desc',
        resourceType: ResourceType.MCPSERVER,
        permBits: RoleBits.EDITOR,
      },
      {
        accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
        name: 'com_ui_mcp_server_role_owner',
        description: 'com_ui_mcp_server_role_owner_desc',
        resourceType: ResourceType.MCPSERVER,
        permBits: RoleBits.OWNER,
      },
      {
        accessRoleId: AccessRoleIds.REMOTE_AGENT_VIEWER,
        name: 'com_ui_remote_agent_role_viewer',
        description: 'com_ui_remote_agent_role_viewer_desc',
        resourceType: ResourceType.REMOTE_AGENT,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.REMOTE_AGENT_EDITOR,
        name: 'com_ui_remote_agent_role_editor',
        description: 'com_ui_remote_agent_role_editor_desc',
        resourceType: ResourceType.REMOTE_AGENT,
        permBits: RoleBits.EDITOR,
      },
      {
        accessRoleId: AccessRoleIds.REMOTE_AGENT_OWNER,
        name: 'com_ui_remote_agent_role_owner',
        description: 'com_ui_remote_agent_role_owner_desc',
        resourceType: ResourceType.REMOTE_AGENT,
        permBits: RoleBits.OWNER,
      },
      {
        accessRoleId: AccessRoleIds.SKILL_VIEWER,
        name: 'com_ui_role_viewer',
        description: 'com_ui_role_viewer_desc',
        resourceType: ResourceType.SKILL,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.SKILL_EDITOR,
        name: 'com_ui_role_editor',
        description: 'com_ui_role_editor_desc',
        resourceType: ResourceType.SKILL,
        permBits: RoleBits.EDITOR,
      },
      {
        accessRoleId: AccessRoleIds.SKILL_OWNER,
        name: 'com_ui_role_owner',
        description: 'com_ui_role_owner_desc',
        resourceType: ResourceType.SKILL,
        permBits: RoleBits.OWNER,
      },
      {
        accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
        name: 'com_ui_role_viewer',
        description: 'com_ui_role_viewer_desc',
        resourceType: ResourceType.SHARED_LINK,
        permBits: RoleBits.VIEWER,
      },
      {
        accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
        name: 'com_ui_role_owner',
        description: 'com_ui_role_owner_desc',
        resourceType: ResourceType.SHARED_LINK,
        permBits: RoleBits.OWNER,
      },
    ];

    await getDb()
      .insert(accessRoles)
      .values(defaultRoles.map(toInsertValues))
      .onConflictDoNothing({ target: [accessRoles.accessRoleId, accessRoles.tenantId] });

    const ids = defaultRoles.map((role) => String(role.accessRoleId));
    const rows = await getDb()
      .select()
      .from(accessRoles)
      .where(inArray(accessRoles.accessRoleId, ids));

    const result: Record<string, IAccessRole> = {};
    for (const row of rows) {
      result[row.accessRoleId] = toAccessRoleDoc(row);
    }
    return result;
  }

  /**
   * Helper to get the appropriate role for a set of permissions
   * @param resourceType - The type of resource
   * @param permBits - The permission bits
   * @returns The matching role or null if none found
   */
  async function getRoleForPermissions(
    resourceType: string,
    permBits: PermissionBits | RoleBits,
  ): Promise<IAccessRole | null> {
    const exactMatch = await findRoleByPermissions(resourceType, permBits);
    if (exactMatch) {
      return exactMatch;
    }

    /** If no exact match, the closest role without exceeding permissions */
    const rows = await getDb()
      .select()
      .from(accessRoles)
      .where(eq(accessRoles.resourceType, resourceType))
      .orderBy(desc(accessRoles.permBits));

    const match = rows.find((role) => (role.permBits & permBits) === role.permBits);
    return match ? toAccessRoleDoc(match) : null;
  }

  return {
    createRole,
    updateRole,
    deleteRole,
    getAllRoles,
    findRoleById,
    seedDefaultRoles,
    findRoleByIdentifier,
    getRoleForPermissions,
    findRoleByPermissions,
    findRolesByResourceType,
  };
}

export type AccessRoleMethods = ReturnType<typeof createAccessRoleMethods>;
