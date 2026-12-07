CREATE TABLE product_articles (
  slug text NOT NULL CHECK(slug ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  revision integer NOT NULL CHECK(revision>0),
  title text NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 20000),
  category text NOT NULL CHECK(category IN ('feature','guide','troubleshooting','integration','policy','release')),
  state text NOT NULL CHECK(state IN ('draft','published','withdrawn')),
  author_id uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(slug,revision)
);
ALTER TABLE product_articles ENABLE ROW LEVEL SECURITY;
CREATE POLICY article_editor ON product_articles USING (EXISTS(
 SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=current_setting('app.article_session',true)
 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.is_super_admin AND u.status='active'
)) WITH CHECK (EXISTS(
 SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=current_setting('app.article_session',true)
 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.is_super_admin AND u.status='active' AND author_id=u.id
));
REVOKE ALL ON product_articles FROM rag_runtime;
GRANT SELECT,INSERT ON product_articles TO rag_runtime;
CREATE INDEX live_article_versions ON product_articles(slug,revision DESC) WHERE state<>'draft';
CREATE FUNCTION public.current_product_articles()
RETURNS TABLE(slug text,revision integer,title text,body text,category text,updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT a.slug,a.revision,a.title,a.body,a.category,a.updated_at FROM (
   SELECT DISTINCT ON(v.slug) v.* FROM public.product_articles v WHERE v.state<>'draft' ORDER BY v.slug,v.revision DESC
 ) a WHERE a.state='published'
$$;
REVOKE ALL ON FUNCTION public.current_product_articles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_product_articles() TO rag_runtime;
ALTER TABLE support_agents DROP CONSTRAINT support_agents_scope_check,
 ADD CHECK(scope IN ('account:read','knowledge:read'));

CREATE FUNCTION public.audit_product_article() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO public.audit_logs(actor_user_id,action,target_type,metadata)
 VALUES(NEW.author_id,'knowledge.'||NEW.state,'product_article',jsonb_build_object('slug',NEW.slug,'revision',NEW.revision));
 RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.audit_product_article() FROM PUBLIC;
CREATE TRIGGER audit_article AFTER INSERT ON product_articles FOR EACH ROW EXECUTE FUNCTION public.audit_product_article();
